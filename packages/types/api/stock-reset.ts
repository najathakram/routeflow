/**
 * Row 562 S2a (specs/inventory-reset/PLAN.md §3; SA-794): the shapes of a stock reset's scope, target and preview,
 * shared by web and mobile. The API may only `import type` from here, so it keeps literal copies of the constants in
 * `apps/api/src/inventory/stock-reset-scope.ts`, pinned equal by `stock-reset-parity.spec.ts`.
 *
 * A reset is a stock count whose lines are pre-filled with the target (S2b). This slice only reads: it resolves the
 * scope, judges each product's eligibility and previews what the reset would change.
 */

export const STOCK_RESET_SCOPE_KINDS = ["all", "chosen"] as const;
export type StockResetScopeKind = (typeof STOCK_RESET_SCOPE_KINDS)[number];

/** "All products" (account admins only, owner 2026-10-15 Q1), or chosen categories and products. */
export type StockResetScope =
  | { kind: "all" }
  | {
      kind: "chosen";
      /** Effective categories: the product's own, else its family's (case-insensitive). */
      categories: string[];
      /** Products whose category (and whose family's) is null or blank. */
      includeUncategorized: boolean;
      /** Chosen products; a chosen family means its variants. */
      productIds: string[];
    };

/** The target: a whole number in the base unit (`unitLabel` null) or in one ladder unit. Zero ignores the unit. */
export interface StockResetTarget {
  qty: number;
  unitLabel: string | null;
}

/**
 * Why a product in scope is left out (PLAN §2.2), in the order they are judged. One reason per product.
 * - FAMILY: a family container, never stocked (its variants hold the stock).
 * - HAS_VARIANTS: a family-role parent; left out for a target above 0 (at 0 its own stock is cleared).
 * - INACTIVE: an inactive product, unless the reset includes inactive products.
 * - IN_OPEN_COUNT: already in another OPEN or REVIEW count.
 * - NO_SUCH_UNIT: the product has no unit by the target's name.
 * - QTY_TOO_LARGE: the target in pieces is over `STOCK_RESET_LIMITS.maxTargetPieces`.
 */
export const STOCK_RESET_EXCLUDE_REASONS = [
  "FAMILY",
  "HAS_VARIANTS",
  "INACTIVE",
  "IN_OPEN_COUNT",
  "NO_SUCH_UNIT",
  "QTY_TOO_LARGE",
] as const;
export type StockResetExcludeReason = (typeof STOCK_RESET_EXCLUDE_REASONS)[number];

/** PLAN §3 named constants. */
export const STOCK_RESET_LIMITS = {
  /** Memory and duration bound of one reset; reset by category above it. */
  maxProducts: 25_000,
  /** The 10-14 select-all cap (= RULE_TARGETS_MAX_PER_REQUEST). */
  maxPickedProducts: 1_000,
  maxCategories: 200,
  /** The confirm asks for the typed product count at or above this many products (or for All). */
  typedConfirmMin: 50,
  /** The biggest changes listed in the preview. */
  previewSample: 20,
  /** The largest target, in pieces. */
  maxTargetPieces: 9_999_999,
  /** Minutes of no progress after which an unfinished reset session is a stale orphan (R4); the next reset finishes or discards it. */
  staleMinutes: 10,
} as const;

/** The preview request (`POST /inventory/stock-resets/preview`). */
export interface StockResetPreviewRequest {
  scope: StockResetScope;
  target: StockResetTarget;
  includeInactive: boolean;
}

export interface StockResetSampleRow {
  productId: string;
  name: string;
  current: number;
  target: number;
  delta: number;
}

export interface StockResetOpenCount {
  sessionId: string;
  sessionName: string | null;
  productCount: number;
}

export interface StockResetUnitOption {
  unitLabel: string;
  productCount: number;
}

/**
 * What the reset would change. The money figures are null for a caller who may not see cost (`maySeeCost`), and the
 * value sums leave out products with no cost (`missingCostCount`). `previewToken` binds the apply to exactly this
 * scope, target and set of products (stock values are left out: they move all day).
 */
export interface StockResetPreview {
  productCount: number;
  previewToken: string;
  unitsAdded: number;
  unitsRemoved: number;
  valueBefore: number | null;
  valueAfter: number | null;
  missingCostCount: number;
  goingOutOfStock: number;
  backInStock: number;
  backInStockSubscribers: number;
  /** Tobacco products (SA-794 CH3: only the tobacco report carries ending stock). */
  regulatedCount: number;
  /** PENDING or CONFIRMED orders that include these products (owner Q2: nothing is subtracted). */
  openOrderCount: number;
  inactiveCount: number;
  excluded: Record<StockResetExcludeReason, number>;
  openCounts: StockResetOpenCount[];
  unitOptions: StockResetUnitOption[];
  sample: StockResetSampleRow[];
  lastReset: { at: string; byName: string | null } | null;
}

/** The apply request (`POST /inventory/stock-resets`): the preview's body plus the id, the reason and the preview's token. */
export interface StockResetApplyRequest extends StockResetPreviewRequest {
  /** A fresh UUID v4 per attempt; it becomes the id of the reset's count session, so a retry names the same reset. */
  requestId: string;
  /** Why the stock is reset (3 to 200 characters); kept in the audit trail. */
  reason: string;
  previewToken: string;
}

/** Why a product the reset covered was skipped at the commit (it can no longer be reset), with its name when known. */
export interface StockResetSkippedProduct {
  productId: string;
  name?: string;
  reason: "PRODUCT_DELETED" | "PRODUCT_IS_FAMILY" | "PRODUCT_INACTIVE";
}

/**
 * What an apply did. `applied` = movements written (products whose stock really changed); `previewedCount` = the products the
 * preview token covered, so the screen can say "N of M" when some were skipped, deleted or already at the target.
 */
export interface StockResetApplyOutcome {
  sessionId: string;
  applied: number;
  previewedCount: number;
  skippedProducts: StockResetSkippedProduct[];
  /** Products left out because another open count holds them (the count's name is on each row). */
  openCounts: StockResetOpenCount[];
  /** True when this id had already been applied: nothing new was written. */
  alreadyCommitted?: boolean;
  /** Earlier resets of this business that stopped part-way and were older than the stale limit, with what became of each. */
  staleResets?: StockResetStaleOutcome[];
}

/** FINISHED: it had stock movements, so this reset completed it. DISCARDED: it had none. LEFT: the caller may not reset its scope. */
export interface StockResetStaleOutcome {
  sessionId: string;
  result: "FINISHED" | "DISCARDED" | "LEFT";
}
