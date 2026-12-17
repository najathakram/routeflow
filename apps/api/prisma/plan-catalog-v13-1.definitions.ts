/**
 * Plan catalog v13-1 definitions (W-2255). The pricing page's "What every plan includes" list is a
 * promise to every on-sale plan, but v13's STARTER lacks seven of the flags behind it (they were
 * Growth-and-up in v11). v13-1 is v13 with ONLY STARTER's and GROWTH's featureFlags widened:
 * every price, cap, sortOrder, name, LITE/SCALE/ENTERPRISE row and addon SKU is v13's, deep-equal.
 *
 * A NEW version, never an amendment of v13 (PlanVersion rows are immutable history). Existing
 * tenants are NOT re-pinned: they pick the flags up through "flags gain forward"
 * (`effectivePlanFlags`, plan-catalog.constants.ts). Named "v13-1", never "v14": the DB `version`
 * number is just max+1 and no code reads it.
 *
 * Pure data, no DB/Prisma import. publish-plan-catalog-v13-1.ts imports from here.
 */
import { annualPrice } from "../src/billing/billing-math";
import type { AddonSeed, DefinitionSeed } from "./plan-catalog-v11.definitions";
import type { PublishedVersionRef } from "./plan-catalog-v12.definitions";
import {
  V13_ADDON_SEEDS,
  V13_DEFINITIONS,
  buildV13Rows,
  type PublishedCatalogRows,
  type V13Rows,
} from "./plan-catalog-v13.definitions";

/** The seven flags STARTER gains (every one is on the site's every-plan list). */
export const V13_1_STARTER_ADDED_FLAGS: readonly string[] = [
  "flag.reports",
  "flag.ap_bills",
  "flag.credit_limits",
  "flag.pricing_tiers",
  "flag.analytics",
  "addon.buyer_portal",
  "flag.import_integrations",
] as const;

/** GROWTH is "Everything in Starter, plus": it only lacked flag.import_integrations. */
export const V13_1_GROWTH_ADDED_FLAGS: readonly string[] = ["flag.import_integrations"] as const;

const widen = (d: DefinitionSeed, added: readonly string[]): DefinitionSeed => ({
  ...d,
  featureFlags: [...new Set([...d.featureFlags, ...added])],
});

/** V13_DEFINITIONS with ONLY STARTER's and GROWTH's featureFlags widened (deduped, order kept). */
export const V13_1_DEFINITIONS: DefinitionSeed[] = V13_DEFINITIONS.map((d) =>
  d.planKey === "STARTER"
    ? widen(d, V13_1_STARTER_ADDED_FLAGS)
    : d.planKey === "GROWTH"
      ? widen(d, V13_1_GROWTH_ADDED_FLAGS)
      : d,
);

/** Unchanged from v13: v13-1 adds no SKU and retires none. */
export const V13_1_ADDON_SEEDS: AddonSeed[] = V13_ADDON_SEEDS;

/** createMany-ready rows (minus planVersionId) + the DRAFT's notes, for v13-1. */
export function buildV13_1Rows(published: PublishedVersionRef | null): V13Rows {
  const base = buildV13Rows(published);
  return {
    ...base,
    notes: published
      ? `v13-1: STARTER carries every "every plan includes" flag (W-2255), drafted from v${published.version}`
      : `v13-1: STARTER carries every "every plan includes" flag (W-2255)`,
    definitionRows: V13_1_DEFINITIONS.map((d) => ({
      planKey: d.planKey,
      name: d.name,
      monthlyPrice: d.monthlyPrice,
      annualPrice: d.monthlyPrice == null ? null : annualPrice(d.monthlyPrice),
      isCustom: d.isCustom,
      customersIncluded: d.customersIncluded,
      seatsIncluded: d.seatsIncluded,
      routesConcurrent: d.routesConcurrent,
      scansIncluded: d.scansIncluded,
      msgsIncluded: d.msgsIncluded,
      featureFlags: d.featureFlags,
      sortOrder: d.sortOrder,
    })),
  };
}

/** A catalog's STARTER carries every added flag: v13-1's identity marker (noop / resume). */
export function starterCarriesV13_1Flags(
  definitions: readonly { planKey: string; featureFlags: readonly string[] }[],
): boolean {
  const starter = definitions.find((d) => d.planKey === "STARTER");
  return !!starter && V13_1_STARTER_ADDED_FLAGS.every((f) => starter.featureFlags.includes(f));
}

const DEF_FIELDS = [
  "name",
  "monthlyPrice",
  "annualPrice",
  "isCustom",
  "customersIncluded",
  "seatsIncluded",
  "routesConcurrent",
  "scansIncluded",
  "msgsIncluded",
  "featureFlags",
  "sortOrder",
] as const;
const SKU_FIELDS = [
  "name",
  "monthlyPrice",
  "unit",
  "includedAtPlan",
  "meteredKey",
  "capacityPerUnit",
  "stackable",
  "grantsFlags",
  "sortOrder",
] as const;

/** Prisma Decimal / number / null to a comparable JSON value. */
function norm(v: unknown): unknown {
  if (v == null) return null;
  if (typeof v === "object" && !Array.isArray(v)) {
    const n = Number((v as { toString(): string }).toString());
    return Number.isFinite(n) ? n : v;
  }
  return v;
}

/**
 * v13-1 is "v13 + wider STARTER/GROWTH flags" ONLY IF what is PUBLISHED in the target DB is v13.
 * Diffs that catalog against buildV13Rows, ignoring STARTER's and GROWTH's featureFlags only; any
 * other difference (a post-v13 Plans-editor edit, a missing or extra plan or SKU) is listed and
 * the publisher REFUSES, so a live edit is never silently reverted. `[]` = safe to publish.
 */
export function diffPublishedAgainstV13(published: PublishedCatalogRows): string[] {
  const v13 = buildV13Rows(null);
  const out: string[] = [];
  const pubDefs = new Map(published.definitions.map((d) => [d.planKey, d]));
  const wantDefs = new Map(v13.definitionRows.map((d) => [d.planKey as string, d]));
  for (const key of new Set([...pubDefs.keys(), ...wantDefs.keys()])) {
    const got = pubDefs.get(key);
    const want = wantDefs.get(key);
    if (!got) out.push(`PlanDefinition ${key}: missing from the published version`);
    else if (!want) out.push(`PlanDefinition ${key}: not in v13 (published has it)`);
    else
      for (const f of DEF_FIELDS) {
        if ((key === "STARTER" || key === "GROWTH") && f === "featureFlags") continue;
        const a = JSON.stringify(norm(got[f]));
        const b = JSON.stringify(norm((want as unknown as Record<string, unknown>)[f]));
        if (a !== b) out.push(`PlanDefinition ${key}.${f}: published ${a}, v13 ${b}`);
      }
  }
  const pubSkus = new Map(published.addonSkus.map((s) => [s.sku, s]));
  const wantSkus = new Map(v13.addonSkuRows.map((s) => [s.sku as string, s]));
  for (const sku of new Set([...pubSkus.keys(), ...wantSkus.keys()])) {
    const got = pubSkus.get(sku);
    const want = wantSkus.get(sku);
    if (!got) out.push(`AddonSku ${sku}: missing from the published version`);
    else if (!want) out.push(`AddonSku ${sku}: not in v13 (published has it)`);
    else
      for (const f of SKU_FIELDS) {
        const a = JSON.stringify(norm(got[f]));
        const b = JSON.stringify(norm((want as unknown as Record<string, unknown>)[f]));
        if (a !== b) out.push(`AddonSku ${sku}.${f}: published ${a}, v13 ${b}`);
      }
  }
  return out;
}
