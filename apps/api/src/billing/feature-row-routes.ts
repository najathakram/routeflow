import { roundMoney } from "@routeflow/pricing";
import type { FeaturePlanGives, FeatureRoute } from "@routeflow/types";
import { isDefaultGrantedAddon, type FeatureDef } from "./feature-registry";
import {
  effectivePlanFlags,
  findPlanDefinition,
  isAddonIncludedAtPlan,
  isInviteOnlyPlanKey,
} from "./plan-catalog.constants";

/**
 * W-1954 A1b: the catalog facts a Setup row prints beside a feature: how a business normally gets it (`includedIn`) and
 * what its own plan gives for it (`planGives`). Pure over two catalog versions already read; no database, no web math.
 */
export interface CatalogVersionFacts {
  id: string;
  definitions: ReadonlyArray<{
    planKey: string;
    name?: string | null;
    monthlyPrice?: unknown;
    featureFlags: readonly string[];
  }>;
  addonSkus: ReadonlyArray<{
    sku: string;
    name?: string | null;
    monthlyPrice?: unknown;
    grantsFlags?: readonly string[];
    includedAtPlan?: string | null;
  }>;
}

export interface RowCatalogFacts {
  /** The live (published) catalog: the only source of prices. Null when none is published. */
  published: CatalogVersionFacts | null;
  /** The catalog version the business is pinned to: the source of its own plan's answer. */
  pinned: CatalogVersionFacts | null;
  planKey: string;
}

/**
 * The two catalog reads a row's `includedIn` and `planGives` need. A read that fails leaves its side null, so a page still
 * loads while the catalog is down. The ONE loader: the Setup page and the change-set dry run both call it.
 */
export async function loadRowCatalogFacts(
  catalog: {
    getPublishedVersion(): Promise<CatalogVersionFacts | null>;
    getVersionForTenant(id: string): Promise<CatalogVersionFacts | null>;
  },
  planKey: string,
  pinnedId: string,
): Promise<RowCatalogFacts> {
  const [published, pinned] = await Promise.all([
    catalog.getPublishedVersion().catch(() => null),
    catalog.getVersionForTenant(pinnedId).catch(() => null),
  ]);
  return { published, pinned, planKey };
}

/** The flag strings a feature goes by in a catalog: its key, and the dotted bridge name when it has one. */
const flagNames = (def: FeatureDef): string[] =>
  def.billing.catalogFlag ? [def.key, def.billing.catalogFlag] : [def.key];

const isAddonKeyed = (def: FeatureDef): boolean =>
  def.gate.via === "RequireAddon" || def.gate.via === "guard";

/** A catalog price as a 2-decimal string, or null when the catalog gives none. */
function price(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? roundMoney(n).toFixed(2) : null;
}

/** Paid routes cheapest first, then free ones, then unpriced ones; ties keep the catalog's order. */
function rank(r: FeatureRoute): number {
  if (r.monthlyPrice === null) return Number.MAX_SAFE_INTEGER;
  const n = Number(r.monthlyPrice);
  return n > 0 ? n : Number.MAX_SAFE_INTEGER - 1;
}

export function includedInFor(def: FeatureDef, live: CatalogVersionFacts | null): FeatureRoute[] {
  if (!live) return [];
  const names = flagNames(def);
  const routes: FeatureRoute[] = [];
  for (const d of live.definitions) {
    if (isInviteOnlyPlanKey(d.planKey)) continue;
    if (!d.featureFlags.some((f) => names.includes(f))) continue;
    routes.push({
      kind: "plan",
      key: d.planKey,
      name: d.name ?? d.planKey,
      monthlyPrice: price(d.monthlyPrice),
    });
  }
  for (const sku of live.addonSkus) {
    const grants =
      def.billing.skus.includes(sku.sku) || (sku.grantsFlags ?? []).some((f) => names.includes(f));
    if (grants) {
      routes.push({
        kind: "extra",
        key: sku.sku,
        name: sku.name ?? sku.sku,
        monthlyPrice: price(sku.monthlyPrice),
      });
      // The plans at and above `includedAtPlan` bundle the extra for free, so they are routes too.
      for (const d of live.definitions) {
        if (
          sku.includedAtPlan &&
          !isInviteOnlyPlanKey(d.planKey) &&
          isAddonIncludedAtPlan(sku.includedAtPlan, d.planKey) &&
          !routes.some((r) => r.kind === "plan" && r.key === d.planKey)
        ) {
          routes.push({
            kind: "plan",
            key: d.planKey,
            name: d.name ?? d.planKey,
            monthlyPrice: price(d.monthlyPrice),
          });
        }
      }
    }
  }
  return routes
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
    .map((e) => e.r);
}

/** What the business's own plan gives for the key, with no exception and no purchased extra. */
export function planGivesFor(def: FeatureDef, facts: RowCatalogFacts): FeaturePlanGives | null {
  const pinned = facts.pinned;
  if (!pinned) return null;
  const plan = findPlanDefinition(pinned.definitions, facts.planKey);
  if (!plan) return null;
  const names = flagNames(def);
  const flags = effectivePlanFlags(plan, pinned.id, facts.published);
  const bundled = pinned.addonSkus.some(
    (s) =>
      (def.billing.skus.includes(s.sku) || (s.grantsFlags ?? []).some((f) => names.includes(f))) &&
      isAddonIncludedAtPlan(s.includedAtPlan, facts.planKey),
  );
  return {
    planKey: facts.planKey,
    planName: plan.name ?? facts.planKey,
    // The resolver's own default-grant rule (`requires` included) for add-on-keyed rows; flag-keyed rows read the flag.
    on:
      isDefaultGrantedAddon(def, [], flags) ||
      (def.defaultGranted && !isAddonKeyed(def)) ||
      bundled ||
      flags.some((f) => names.includes(f)),
  };
}
