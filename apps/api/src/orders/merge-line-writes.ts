/**
 * B776 (CRITICAL, SA-101(1)) — shared catalog-line write planning for `mergeAllPendingForCustomer`
 * and `forceConsolidateCustomer`. Replaces each method's own "bump the winner's overlapping line,
 * then create a line for every loser-only product" pair of loops: both now build PER-PRODUCT
 * PACK GROUPS first (`merge-pack-resolve.ts`) and emit one write PER GROUP, so a product whose
 * contributing lines disagree on pack never folds across that disagreement.
 */
import { allocateSplitFreeUnits } from "./merge-split-promo";
import { PriceType } from "@prisma/client";
import {
  copyCategoryTaxSnapshot,
  hasNullTrio,
  type CategoryTaxType,
  type PromotionRule,
} from "@routeflow/pricing";
import { mergeBoxedContributions } from "./buyer-merge-pricing";
import { groupContributionsByPack, type PackCandidate } from "./merge-pack-resolve";
import { compositionStampOf } from "./order-composition";
import { foldTarget } from "./fold-target";
import { foldedPieceTax, hasPieceTax } from "./held-piece-tax";
import {
  carryOverrideStamp,
  hasOverrideStamp,
  type OverrideStamp,
} from "../common/restriction-override-columns";
import type { OrderItemAuthorChannel } from "./line-author-channel";
import type { UnlistedMergeItem } from "./merge-unlisted-lines";

export { compositionStampOf };

export interface MergeLine extends PackCandidate, Partial<OverrideStamp> {
  /** Set only on the winner's own existing OrderItem row — identity distinguishes it in a group. */
  id?: string;
  productId: string | null;
  unitPrice: unknown;
  subtotal: unknown;
  priceType: PriceType;
  originalPrice: unknown;
  overrideReason: string | null;
  overriddenBy: string | null;
  notes: string | null;
  promoFreeUnits: unknown;
  trackedCategoryId: string | null;
  /** B297 (SA-098a) — a Prisma `Decimal` at the real callsite (like `unitPrice`); coerced at use. */
  categoryTaxType: CategoryTaxType | null;
  categoryTaxRate: unknown;
  categoryPriceIncludesTax: boolean | null;
  /** #2717 M3: composition provenance; a FIXED line folds only with the same recipeVersion. */
  compositionMode?: string | null;
  recipeId?: string | null;
  recipeVersion?: number | null;
  /** SA-716: the line's backorder marker (PIECES); a merge CARRIES it, never recomputes it. */
  backorderedPieces?: unknown;
  /** SA ruling (#3418): the line's author marker; a loser's is RESOLVED first (`loserLinesOf`). Unset = BUYER. */
  authorChannel?: string | null;
  createdAt?: Date | string | null;
  /** W-3008 (`markOwnPack`): the size of a plain line sold before its product's pack changed; unset = today's pack. */
  ownPack?: number;
  /** W-3068: the pack a taxed plain line was sold in, when it is not today's; unset = today's. */
  soldPack?: number;
  /** W-3068: its stored tax, read by the fold only. */
  categoryTaxAmount?: unknown;
  /** W-1187: a LOSER line's rank in the sequence the merge appends in (`loserLineRanks`); unset on a winner line. */
  appendRank?: number;
}

/** A loser line the caller did not rank sorts after every ranked one. */
const UNRANKED = Number.MAX_SAFE_INTEGER;
const rankOf = (li: MergeLine): number => li.appendRank ?? UNRANKED;

/** Row 510: extends the staff-override stamp (a created line carries the losing line's; NULL columns when none). */
export interface MergeLineWriteData extends OverrideStamp {
  productId: string;
  qty: number;
  /**
   * W-1187 (D4): where this created line goes in the winner: the smallest `appendRank` among the loser lines folded into
   * it (a loser-only product whose lines fold into one takes its earliest line's slot). REQUIRED, so the compiler finds
   * every producer; the caller sorts the creates (and the unlisted lines) by it and stamps `position` in that order.
   */
  appendRank: number;
  boxes: number | null;
  pieces: number | null;
  /** SA-101(1)(c): the pack this line was actually priced at — never the live product row. */
  unitsPerBox: number | null;
  unitPrice: number;
  subtotal: number;
  promoFreeUnits: number | null;
  priceType: PriceType;
  originalPrice: number | null;
  overrideReason: string | null;
  overriddenBy: string | null;
  notes: string | null;
  trackedCategoryId: string | null;
  /** B297/SA-098a: a new winner line is a new sale — COPIED verbatim from the losing line
   * (`copyCategoryTaxSnapshot` — a merge is not a new sale, never re-derived from the live category). */
  categoryTaxType: CategoryTaxType | null;
  categoryTaxRate: number | null;
  categoryPriceIncludesTax: boolean | null;
  /** W-3068: the folded lines' per-piece tax, held or priced by the recompute after the merge; absent on other lines. */
  categoryTaxAmount?: number;
  /** #2717 M3: a moved/created FIXED line keeps the recipe stamp it had; absent on plain lines. */
  compositionMode?: string;
  recipeId?: string | null;
  recipeVersion?: number | null;
  /** SA-716: Σ of the folded losing lines' markers; absent (= 0) when none carried one. */
  backorderedPieces?: number;
  /** SA ruling (#3418): the folded line's OWN author: STAFF only when every folded contribution was STAFF. */
  authorChannel: OrderItemAuthorChannel;
  /** W-3008: the oldest date of the folded lines: what sizes a plain line (products/pack-history.ts). */
  createdAt?: Date;
}

type MergeLineUpdateData = Pick<
  MergeLineWriteData,
  "qty" | "boxes" | "pieces" | "unitsPerBox" | "subtotal" | "createdAt" | "categoryTaxAmount"
> & {
  promoFreeUnits?: number | null;
  backorderedPieces?: number;
  authorChannel?: "BUYER";
} & Partial<OverrideStamp>;

export type MergeLineWrite =
  | { kind: "update"; lineId: string; data: MergeLineUpdateData }
  /** W-3008: `ownPack` is the created line's size when it is not today's pack; read by the free goods step, never stored. */
  | { kind: "create"; data: MergeLineWriteData; ownPack?: number };

export interface MergeWarning {
  /** SA-124: `packMismatch` is a genuine disagreement (packsSeen has 2+ entries); `livePackFallback`
   * is SA-101(a)'s branch-4 last resort (a box-unaware contribution with no snapshot and no split —
   * `packsSeen` here is always the single live pack every such contribution resolved to). The two
   * are independent: a product can emit either, both, or neither. */
  kind: "packMismatch" | "livePackFallback";
  productId: string;
  packs: number[];
}

export interface BuildMergeLineWritesOptions {
  promos: PromotionRule[];
  canEarnNew: boolean;
  categoryFor: (productId: string) => string | null;
  liveUnitsPerBoxFor: (productId: string) => number;
}

/** Fold key: lines of one product fold only at the same composition (FIXED version, or plain) and the same own size (W-3008), sold in the same pack (W-3068). */
const versionKey = (li: MergeLine): string =>
  `${li.compositionMode === "FIXED" ? `FIXED:${li.recipeVersion ?? ""}` : ""}|${li.ownPack ?? ""}|${li.soldPack ?? ""}`;

const oldestDate = (lines: readonly MergeLine[]): { createdAt?: Date } => {
  const dates = lines.flatMap((li) => (li.createdAt ? [new Date(li.createdAt).getTime()] : []));
  return dates.length > 0 ? { createdAt: new Date(Math.min(...dates)) } : {};
};

/** SA-716: the markers of `lines` summed at the column's 3 decimals; the carried value. */
const markerSum = (lines: readonly MergeLine[]): number =>
  Math.round(lines.reduce((sum, li) => sum + (Number(li.backorderedPieces) || 0), 0) * 1000) / 1000;

/** SA ruling (#3418): the author of a line folded from `lines`: STAFF only when each is positively STAFF. */
const authorOfFold = (lines: readonly MergeLine[]): OrderItemAuthorChannel =>
  lines.every((li) => li.authorChannel === "STAFF") ? "STAFF" : "BUYER";

/** `unitsPerBox` a NON-boxed line ends up written with — matches computeLineSubtotal's own
 * "boxed only when boxes != null" contract: a group whose resolved pack is <= 1 never boxes. */
const packForWrite = (pack: number, boxes: number | null) =>
  boxes != null && pack > 1 ? pack : null;

export function buildMergeLineWrites(
  winnerLines: readonly MergeLine[],
  loserLines: readonly MergeLine[],
  opts: BuildMergeLineWritesOptions,
): { writes: MergeLineWrite[]; warnings: MergeWarning[] } {
  const loserByProduct = new Map<string, MergeLine[]>();
  for (const li of loserLines) {
    if (!li.productId) continue;
    const list = loserByProduct.get(li.productId) ?? [];
    list.push(li);
    loserByProduct.set(li.productId, list);
  }
  // SA-124a: a product may carry MORE THAN ONE winner line — the durable result of an earlier
  // pack-mismatch sweep (two lines, at two packs, both left on the winner order). Collapsing to
  // one-per-product here (the old `Map<string, MergeLine>`, last-write-wins) silently dropped
  // whichever winner line lost the overwrite from every later merge/sweep touching that product.
  const winnerByProduct = new Map<string, MergeLine[]>();
  for (const li of winnerLines) {
    if (!li.productId) continue;
    const list = winnerByProduct.get(li.productId) ?? [];
    list.push(li);
    winnerByProduct.set(li.productId, list);
  }
  const productIds = new Set<string>([...winnerByProduct.keys(), ...loserByProduct.keys()]);

  const writes: MergeLineWrite[] = [];
  const warnings: MergeWarning[] = [];

  // #2717 M3 (C9a/C9b): split every product's contributions by composition first, so a FIXED line
  // never folds across a recipe version (or with a plain line). One bucket per product otherwise.
  const versionBuckets: Array<{ productId: string; winner: MergeLine[]; losers: MergeLine[] }> = [];
  for (const productId of productIds) {
    const w = winnerByProduct.get(productId) ?? [];
    const l = loserByProduct.get(productId) ?? [];
    const keys = new Set([...w, ...l].map(versionKey));
    if (keys.size <= 1) versionBuckets.push({ productId, winner: w, losers: l });
    else {
      for (const k of keys) {
        versionBuckets.push({
          productId,
          winner: w.filter((li) => versionKey(li) === k),
          losers: l.filter((li) => versionKey(li) === k),
        });
      }
    }
  }
  // B297 row 340 (SA MED-3, `foldTarget`): lines fold only at an equal rate trio. A loser line whose own trio
  // differs from the winner's (a rate change, a category move, newly regulated) is NOT summed into it: it
  // forms its own bucket and moves over as a line of its own, trio copied (a merge is not a new sale).
  const buckets: Array<{ productId: string; winner: MergeLine[]; losers: MergeLine[] }> = [];
  for (const vb of versionBuckets) {
    const clusters: Array<{ rep: MergeLine; winner: MergeLine[]; losers: MergeLine[] }> = [];
    // A line with a stamped trio and a line without one never share a cluster: the unstamped one is priced at the
    // LIVE rate by the recompute, so summing a stamped loser into it would re-price the loser's units (row 340
    // review). Unstamped lines of one category still sum with each other, and so do equal stamped trios.
    const stampedLine = (li: MergeLine) => !hasNullTrio(li as any) || !li.trackedCategoryId;
    const place = (li: MergeLine, asWinner: boolean) => {
      let c = clusters.find(
        (x) => foldTarget(x.rep, li) === "ADD" && stampedLine(x.rep) === stampedLine(li),
      );
      if (!c) {
        c = { rep: li, winner: [], losers: [] };
        clusters.push(c);
      }
      (asWinner ? c.winner : c.losers).push(li);
    };
    // A line with NO stamped trio is "ADD" against every trio of its category, so it must never be the
    // cluster's representative while a stamped line exists (it would pull lines of different trios into one
    // cluster). Stamped lines (winners first) cluster among themselves; unstamped ones then attach to the first
    // cluster of their category, or form their own.
    const stamped = stampedLine;
    const tagged = [
      ...vb.winner.map((li) => ({ li, asWinner: true })),
      ...vb.losers.map((li) => ({ li, asWinner: false })),
    ];
    tagged.filter((t) => stamped(t.li)).forEach((t) => place(t.li, t.asWinner));
    tagged.filter((t) => !stamped(t.li)).forEach((t) => place(t.li, t.asWinner));
    for (const c of clusters)
      buckets.push({ productId: vb.productId, winner: c.winner, losers: c.losers });
  }

  for (const { productId, winner: winnerLinesForProduct, losers } of buckets) {
    if (losers.length === 0) continue; // nothing contributed by any loser — every winner line is untouched.

    // W-3008: lines of an older size stay plain (their date says the size), so today's pack never splits them.
    const older = losers[0].ownPack != null || losers[0].soldPack != null;
    const liveUpb = older ? 1 : opts.liveUnitsPerBoxFor(productId);
    /** W-3068: the tax of `lines` on the one line they become. */
    const taxOf = (...lines: MergeLine[]) =>
      hasPieceTax(lines[0])
        ? { categoryTaxAmount: foldedPieceTax(lines, opts.liveUnitsPerBoxFor(productId)) }
        : {};
    const { groups, disagreement, packsSeen, usedLivePack } = groupContributionsByPack(
      winnerLinesForProduct,
      losers,
      liveUpb,
    );
    if (disagreement) warnings.push({ kind: "packMismatch", productId, packs: packsSeen });
    // SA-124: the live-pack fallback (SA-101(a) branch 4) was computed but silently dropped —
    // a box-unaware contribution with no snapshot and no split resolves at the LIVE product
    // pack, which can drift from what the line was actually priced at. Independent of
    // `disagreement` — a product can fall back to the live pack with or without also disagreeing.
    if (usedLivePack) warnings.push({ kind: "livePackFallback", productId, packs: [liveUpb] });

    // SA-124c: a SECOND winner line can land in the same group as the primary (a legacy
    // same-product duplicate at the same pack, or a diff-add) — it must never be folded into
    // the primary's update (that double-counts it: its own row survives untouched AND its
    // qty gets summed into the primary). Only LOSER contributions are ever fold candidates.
    const winnerSet = new Set(winnerLinesForProduct);

    for (const group of groups) {
      const losersInGroup = group.contributions.filter((c) => !winnerSet.has(c));
      if (losersInGroup.length === 0) continue; // nothing to fold — every line in this group, winner or not, is untouched.

      if (group.isSingleMove) {
        const c = group.contributions[0];
        writes.push({
          kind: "create",
          ownPack: c.ownPack,
          data: {
            productId,
            appendRank: rankOf(c),
            qty: Number(c.qty),
            boxes: c.boxes,
            pieces: c.pieces,
            unitsPerBox: packForWrite(group.pack, c.boxes),
            unitPrice: Number(c.unitPrice),
            subtotal: Number(c.subtotal),
            promoFreeUnits: c.promoFreeUnits != null ? Number(c.promoFreeUnits) : null,
            priceType: c.priceType,
            originalPrice: c.originalPrice != null ? Number(c.originalPrice) : null,
            overrideReason: c.overrideReason,
            overriddenBy: c.overriddenBy,
            notes: c.notes,
            trackedCategoryId: c.trackedCategoryId ?? null,
            ...copyCategoryTaxSnapshot({
              categoryTaxType: c.categoryTaxType,
              categoryTaxRate: c.categoryTaxRate as number | string | null,
              categoryPriceIncludesTax: c.categoryPriceIncludesTax,
            }),
            ...compositionStampOf(c),
            ...carryOverrideStamp(c), // row 510: a fold keeps the acknowledged sale
            ...(markerSum([c]) > 0 ? { backorderedPieces: markerSum([c]) } : {}),
            authorChannel: authorOfFold([c]), // the moved line keeps its own author
            ...oldestDate([c]),
            ...(hasPieceTax(c) ? { categoryTaxAmount: Number(c.categoryTaxAmount ?? 0) } : {}),
          },
        });
        continue;
      }

      const primary = group.winnerInGroup ?? losersInGroup[0];
      // SA-124c: LOSERS only — a second winner line at this same pack (already excluded from
      // losersInGroup) stays out of the fold entirely, never summed into the primary.
      const others = losersInGroup.filter((c) => c !== primary);
      const merged = mergeBoxedContributions(
        [primary, ...others].map((c) => ({
          qty: c.qty,
          boxes: c.boxes,
          pieces: c.pieces,
          promoFreeUnits: c.promoFreeUnits != null ? Number(c.promoFreeUnits) : null,
          priceType: c.priceType,
          overriddenBy: c.overriddenBy,
        })),
        Number(primary.unitPrice),
        group.pack,
        {
          promos: opts.promos,
          productId,
          category: opts.categoryFor(productId),
          canEarnNew: opts.canEarnNew,
          pricePromoApplied: primary.priceType === PriceType.PROMO && primary.originalPrice != null,
        },
      );
      const unitsPerBox = packForWrite(group.pack, merged.boxes);

      if (group.isWinnerGroup) {
        const stampFill = hasOverrideStamp(group.winnerInGroup)
          ? undefined
          : losersInGroup.find((c) => hasOverrideStamp(c));
        writes.push({
          kind: "update",
          lineId: group.winnerInGroup!.id!,
          data: {
            qty: merged.qty,
            boxes: merged.boxes,
            pieces: merged.pieces,
            unitsPerBox,
            subtotal: merged.subtotal,
            // Untouched (key omitted, not re-written) when no contribution ever carried a
            // free-unit snapshot — mirrors the pre-fix conditional spread exactly.
            ...(merged.freeUnits > 0 || merged.storedFreeUnits > 0
              ? { promoFreeUnits: merged.freeUnits > 0 ? merged.freeUnits : null }
              : {}),
            // SA-716: the winner line keeps its own marker and takes the folded losers' on top.
            ...(markerSum(losersInGroup) > 0
              ? { backorderedPieces: markerSum([group.winnerInGroup!, ...losersInGroup]) }
              : {}),
            // Row 510: a winner line with no stamp takes the first folded loser's (it now holds that loser's goods).
            ...(stampFill ? carryOverrideStamp(stampFill) : {}),
            // A buyer's quantity folded into the winner's line makes it BUYER; a staff fold leaves its marker.
            ...(authorOfFold(losersInGroup) === "BUYER" ? { authorChannel: "BUYER" as const } : {}),
            ...oldestDate([group.winnerInGroup!, ...losersInGroup]),
            ...taxOf(group.winnerInGroup!, ...losersInGroup),
          },
        });
      } else {
        writes.push({
          kind: "create",
          ownPack: primary.ownPack,
          data: {
            productId,
            appendRank: Math.min(...losersInGroup.map(rankOf)),
            qty: merged.qty,
            boxes: merged.boxes,
            pieces: merged.pieces,
            unitsPerBox,
            unitPrice: Number(primary.unitPrice),
            subtotal: merged.subtotal,
            promoFreeUnits: merged.freeUnits > 0 ? merged.freeUnits : null,
            priceType: primary.priceType,
            originalPrice: primary.originalPrice != null ? Number(primary.originalPrice) : null,
            overrideReason: primary.overrideReason,
            overriddenBy: primary.overriddenBy,
            notes: primary.notes,
            trackedCategoryId: primary.trackedCategoryId ?? null,
            ...copyCategoryTaxSnapshot({
              categoryTaxType: primary.categoryTaxType,
              categoryTaxRate: primary.categoryTaxRate as number | string | null,
              categoryPriceIncludesTax: primary.categoryPriceIncludesTax,
            }),
            ...compositionStampOf(primary),
            ...carryOverrideStamp([primary, ...others].find((c) => hasOverrideStamp(c))),
            ...(markerSum(losersInGroup) > 0
              ? { backorderedPieces: markerSum(losersInGroup) }
              : {}),
            authorChannel: authorOfFold(losersInGroup),
            ...oldestDate(losersInGroup),
            ...taxOf(...losersInGroup),
          },
        });
      }
    }
  }

  // Row 355: a product left on several lines earns its free units on the COMBINED quantity.
  return { writes: allocateSplitFreeUnits(writes, winnerLines, opts), warnings };
}

/** One line a merge appends to the winner: a catalog create or an unlisted (catalog-free) loser line. */
export type MergeAppend =
  { kind: "catalog"; data: MergeLineWriteData } | { kind: "unlisted"; data: UnlistedMergeItem };

/**
 * W-1187 (D4): every line a merge appends, catalog creates and unlisted lines TOGETHER, in the sequence the losers' carts
 * were laid out (`appendRank`), so write order and position agree. Stable: equal ranks keep catalog before unlisted, then
 * the order they were produced in. Pure.
 */
export function orderMergeAppends(
  writes: readonly MergeLineWrite[],
  unlisted: readonly UnlistedMergeItem[],
): MergeAppend[] {
  const appends: MergeAppend[] = [
    ...writes.flatMap((w): MergeAppend[] =>
      w.kind === "create" ? [{ kind: "catalog", data: w.data }] : [],
    ),
    ...unlisted.map((data): MergeAppend => ({ kind: "unlisted", data })),
  ];
  return appends.sort((a, b) => a.data.appendRank - b.data.appendRank);
}

/** W-1187: a loser's catalog lines (unlisted ones travel separately), each stamped with its rank in the append sequence. */
export const withAppendRanks = <T extends { id?: string | null; productId?: string | null }>(
  lines: readonly T[],
  ranks: ReadonlyMap<string, number>,
) =>
  lines
    .filter((li) => li.productId)
    .map((li) => ({ ...li, appendRank: li.id ? ranks.get(li.id) : undefined }));
