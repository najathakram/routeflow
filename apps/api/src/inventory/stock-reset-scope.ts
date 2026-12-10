/**
 * Row 562 S2a (specs/inventory-reset/PLAN.md §2; SA-794): the pure rules of a stock reset, shared by the preview
 * (this slice) and the apply (S2b), so both judge a product the same way (L-167):
 *   - `mayResetScope`: who may reset what. Fail closed.
 *   - `resetTargetFactor`: the pieces in one of the target's unit, per product; null = the product has no such unit.
 *   - `resetEligibility`: eligible, or the one reason a product is left out.
 *   - `resetPreviewToken`: binds an apply to exactly the scope, target and products it previewed.
 *
 * The constants are literal copies of `@routeflow/types` api/stock-reset.ts (the API may only `import type` from
 * there); the parity case in `stock-reset.controller.spec.ts` pins them equal.
 */
import { createHash } from "node:crypto";
import { ForbiddenException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import {
  packFactorOf,
  packLabelOf,
  namesBase,
  namesPack,
  unitNameKey,
  type LadderProduct,
} from "@routeflow/pricing";
import type {
  StockResetExcludeReason,
  StockResetScope,
  StockResetScopeKind,
  StockResetTarget,
} from "@routeflow/types";
import { isAdminInTenant } from "../common/admin-in-tenant";
import { API_ERROR_CODES } from "../common/api-error-codes";

export const STOCK_RESET_SCOPE_KINDS = [
  "all",
  "chosen",
] as const satisfies readonly StockResetScopeKind[];

export const STOCK_RESET_EXCLUDE_REASONS = [
  "FAMILY",
  "HAS_VARIANTS",
  "INACTIVE",
  "IN_OPEN_COUNT",
  "NO_SUCH_UNIT",
  "QTY_TOO_LARGE",
] as const satisfies readonly StockResetExcludeReason[];

export const STOCK_RESET_LIMITS = {
  maxProducts: 25_000,
  maxPickedProducts: 1_000,
  maxCategories: 200,
  typedConfirmMin: 50,
  previewSample: 20,
  maxTargetPieces: 9_999_999,
  staleMinutes: 10,
} as const;

/**
 * Owner 2026-10-15 Q1: an account admin may reset ALL products; an operator may reset chosen categories or products
 * only. "Admin" is `isAdminInTenant` (a TENANT_ADMIN inside a tenant), never a platform role (r2-b L1), so the apply
 * inherits the same rule. Anything else, including no tenant, an unknown role or an unknown scope kind, is refused.
 */
export function mayResetScope(
  actor: { role?: string | null } | null | undefined,
  tenantId: string | null | undefined,
  scope: { kind?: unknown } | null | undefined,
): boolean {
  const admin = isAdminInTenant(actor, tenantId);
  if (scope?.kind === "all") return admin;
  if (scope?.kind === "chosen") return admin || (actor?.role === UserRole.OPERATOR && !!tenantId);
  return false;
}

/** The 403 the routes send when `mayResetScope` refuses. */
export function assertMayResetScope(
  actor: { role?: string | null } | null | undefined,
  tenantId: string | null | undefined,
  scope: { kind?: unknown },
): void {
  if (mayResetScope(actor, tenantId, scope)) return;
  throw new ForbiddenException({
    code: API_ERROR_CODES.RESET_ALL_ADMIN_ONLY,
    message:
      scope?.kind === "all"
        ? "Only an account admin can reset all products."
        : "You can't reset stock counts.",
  });
}

/** The ladder facts a reset reads per product. */
export interface ResetLadderProduct {
  unitsPerBox: number | null;
  unit: string | null;
  packLabel: string | null;
  baseUnitLabel: string | null;
  units: ReadonlyArray<{ label: string; factorToBase: number }>;
}

const validRows = (p: ResetLadderProduct) =>
  p.units.filter((u) => Number.isInteger(u.factorToBase) && u.factorToBase >= 1);

/** The label rules (`namesBase`, `namesPack`) read only the pack and base names; no price is read or written. */
const asLadder = (p: ResetLadderProduct) => p as unknown as LadderProduct;

/** Does the product have a real pack (more than one piece)? A pack of 1 is not a unit a count can name. */
const hasRealPack = (p: ResetLadderProduct) => packFactorOf(p) > 1;

/**
 * Pieces per one of `unitLabel` for this product (PLAN §2.3). Blank or the base unit's name = 1. Then the product's
 * real pack (its `unitsPerBox` over 1), then a `ProductUnit` row by name (exact, then case-insensitive). Otherwise
 * null: the product has no such unit and is left out (NO_SUCH_UNIT).
 *
 * Unlike the sale ladder (`resolveLadderLevel`), a product with no real pack does NOT answer "Box" with 1 piece:
 * "set to 2 Boxes" must never write 2 pieces for a product sold singly (T2).
 */
export function resetTargetFactor(p: ResetLadderProduct, unitLabel: string | null): number | null {
  const label = (unitLabel ?? "").trim();
  const ladder = asLadder(p);
  if (!label || namesBase(ladder, label)) return 1;
  if (hasRealPack(p) && namesPack(ladder, label)) return packFactorOf(p);
  const rows = validRows(p);
  const row =
    rows.find((u) => u.label === label) ??
    rows.find((u) => unitNameKey(u.label) === unitNameKey(label));
  return row ? row.factorToBase : null;
}

/** The names a product can be reset in besides its base unit: its real pack, then its ladder rows. */
export function resetUnitLabels(p: ResetLadderProduct): string[] {
  const ladder = asLadder(p);
  const labels: string[] = [];
  const seen = new Set<string>();
  const add = (label: string) => {
    const key = unitNameKey(label);
    if (!key || seen.has(key) || namesBase(ladder, label)) return;
    seen.add(key);
    labels.push(label.trim());
  };
  if (hasRealPack(p)) add(packLabelOf(p));
  for (const u of validRows(p)) {
    if (u.factorToBase > 1 && !(hasRealPack(p) && namesPack(ladder, u.label))) add(u.label);
  }
  return labels;
}

/** What `resetEligibility` reads about one product. */
export interface ResetCandidate extends ResetLadderProduct {
  kind: string;
  isActive: boolean;
  /** Has at least one active variant in this tenant (a family-role parent). */
  hasVariants: boolean;
  /** Already in another OPEN or REVIEW count. */
  inOpenCount: boolean;
}

/**
 * Eligible (null), or the ONE reason this product is left out, judged in `STOCK_RESET_EXCLUDE_REASONS` order
 * (PLAN §2.2). A family-role parent at target 0 is eligible: its own (unassigned) stock is cleared (T11).
 */
export function resetEligibility(
  p: ResetCandidate,
  target: StockResetTarget,
  includeInactive: boolean,
): StockResetExcludeReason | null {
  if (p.kind === "FAMILY") return "FAMILY";
  if (p.hasVariants && target.qty > 0) return "HAS_VARIANTS";
  if (!p.isActive && !includeInactive) return "INACTIVE";
  if (p.inOpenCount) return "IN_OPEN_COUNT";
  if (target.qty === 0) return null;
  const factor = resetTargetFactor(p, target.unitLabel);
  if (factor === null) return "NO_SUCH_UNIT";
  if (target.qty * factor > STOCK_RESET_LIMITS.maxTargetPieces) return "QTY_TOO_LARGE";
  return null;
}

/** The target in pieces for an eligible product. Zero ignores the unit. */
export function resetTargetPieces(p: ResetLadderProduct, target: StockResetTarget): number {
  if (target.qty === 0) return 0;
  const factor = resetTargetFactor(p, target.unitLabel);
  if (factor === null) throw new Error("resetTargetPieces: the product has no such unit");
  return target.qty * factor;
}

/** The scope as one canonical value: trimmed, case-folded categories and ids, sorted, deduplicated. */
export function canonicalResetScope(scope: StockResetScope): StockResetScope {
  if (scope.kind === "all") return { kind: "all" };
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  return {
    kind: "chosen",
    categories: uniq((scope.categories ?? []).map((c) => unitNameKey(c)).filter(Boolean)),
    includeUncategorized: scope.includeUncategorized === true,
    productIds: uniq(scope.productIds ?? []),
  };
}

/** The target as a retry repeats it: zero carries no unit label, a number carries the unit's name key. */
export function canonicalResetTarget(target: StockResetTarget) {
  return target.qty === 0
    ? { qty: 0, unitLabel: null }
    : { qty: target.qty, unitLabel: unitNameKey(target.unitLabel ?? "") || null };
}

/**
 * PLAN §2.13: sha256 of the canonical scope, the target, includeInactive and the sorted eligible ids. Stock values are
 * left out (they move all day); a product joining or leaving the eligible set changes the token.
 */
export function resetPreviewToken(input: {
  scope: StockResetScope;
  target: StockResetTarget;
  includeInactive: boolean;
  eligibleIds: readonly string[];
}): string {
  const body = JSON.stringify({
    scope: canonicalResetScope(input.scope),
    target: canonicalResetTarget(input.target),
    includeInactive: input.includeInactive,
    ids: [...input.eligibleIds].sort(),
  });
  return createHash("sha256").update(body).digest("hex");
}
