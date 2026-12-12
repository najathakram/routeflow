import type {
  EffectiveFeature,
  FeatureModeState,
  FeatureRowAction,
  FeatureRowState,
  FeatureRowWhy,
} from "@routeflow/types";
import { featureDefByKey } from "./feature-registry";
import { includedInFor, planGivesFor, type RowCatalogFacts } from "./feature-row-routes";

/**
 * W-1954 A1: the ONE place a Setup row's `served`, `state`, `why` and `actions` are decided, from an
 * `EffectiveFeature` already built by `toEffectiveFeature`. Nothing here reads a second source:
 *
 * - `served` is `serving`, the OLD path's verdict (what the tenant gets while entitlements.mode is "shadow"),
 *   never the resolver's strict answer, which leaves out the dark-gate courtesy (entitlement-authority.service.ts).
 * - `state`: off (not served), not_enforced (served only by the dark-gate courtesy), needs_setup (served, but a
 *   config feature that still has no saved mode and falls back to "unset"), else on.
 * - A1b: `keywords` are the registry's Find synonyms; `includedIn` and `planGives` come from the catalog facts the
 *   caller read once per page (`feature-row-routes.ts`); without facts they are [] and null, never a guess.
 * - `actions` exclude GRANT whenever the row is served, so no click can turn a courtesy into a permanent grant.
 */
export function toFeatureRow(
  f: EffectiveFeature,
  mode: FeatureModeState | undefined,
  facts?: RowCatalogFacts,
): EffectiveFeature {
  const served = f.serving;
  const def = featureDefByKey(f.key);
  const overridable = def?.grant.override !== false;
  const hasOverride = f.source === "OVERRIDE_GRANT" || f.source === "OVERRIDE_DENY";
  const needsSetup =
    served &&
    def?.config?.fallbackMode === "unset" &&
    mode?.source === "REGISTRY_DEFAULT" &&
    mode.value === "unset";

  let state: FeatureRowState = !served ? "off" : f.resolver ? "on" : "not_enforced";
  if (needsSetup) state = "needs_setup";

  let why: FeatureRowWhy = "none";
  if (hasOverride) why = f.detail.kind === "TRIAL" ? "trial" : "override";
  else if (served && !f.resolver) why = "courtesy";
  else if (f.source === "ADDON_SKU") why = "addon";
  else if (f.source === "PRESET") why = "plan";

  const actions: FeatureRowAction[] = [];
  if (overridable && !served) actions.push("GRANT");
  if (overridable && served && f.source !== "OVERRIDE_DENY") actions.push("DENY");
  if (hasOverride) actions.push("CLEAR");
  if (needsSetup) actions.push("SET_UP");

  return {
    ...f,
    served,
    state,
    why,
    actions,
    keywords: [...(def?.keywords ?? [])],
    includedIn: def && facts ? includedInFor(def, facts.published) : [],
    planGives: def && facts ? planGivesFor(def, facts) : null,
  };
}
