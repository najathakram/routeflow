// ─── Feature grants v2 (design 2026-09-17 §2) — the shared contract ────────────────────────
//
// Brief A owns this file; briefs B/C/D import it verbatim, never redeclare a shape here by
// hand. `FEATURE_SOURCE_VALUES` mirrors the Prisma enum `FeatureSource`
// (apps/api/prisma/schema/platform.prisma), pinned set-equal to `@prisma/client` by
// enum-parity.spec.ts via this package's public export surface — see enums.ts's header for
// the convention this follows. `EntitlementsMode` is NOT a Prisma enum: it's the value of the
// system-config key `entitlements.mode` (audited admin PUT), not a DB column.

import type { TenantCapabilities } from "./fulfilment";
import type { InvoiceStartMode } from "./invoice-start-mode";

export const FEATURE_SOURCE_VALUES = [
  "OVERRIDE_DENY",
  "OVERRIDE_GRANT",
  "ADDON_SKU",
  "PRESET",
  "NONE",
  "UNKNOWN",
] as const;
export type FeatureSource = (typeof FEATURE_SOURCE_VALUES)[number];

export const ENTITLEMENTS_MODE_VALUES = ["shadow", "live"] as const;
export type EntitlementsMode = (typeof ENTITLEMENTS_MODE_VALUES)[number];

// SA-1032: the `promotions` feature-config key. Anything but an explicit "off" (no row, "unset",
// "on", an unreadable config) keeps promotions on, so a business that never touched it sees no
// change.
export const PROMOTIONS_MODE_VALUES = ["unset", "on", "off"] as const;
export type PromotionsMode = (typeof PROMOTIONS_MODE_VALUES)[number];
export function promotionsOn(mode?: string | null): boolean {
  return mode !== "off";
}

// W-1954 A3: the two client switches (default-on mode rows, gate none). `GET /tenants/me/features` serves each in `modes` as
// "on" or "off"; anything but an explicit "off" (a missing key, "unset", an old server) is on, so a business that never touched a
// switch sees no change. The API's own copy of the keys is pinned equal by billing/client-switch.census.spec.ts.
export const INVOICE_CHANGE_CUSTOMER_MODE_KEY = "invoice_change_customer";
export const SALE_ACTIVE_CUSTOMERS_ONLY_MODE_KEY = "sale_active_customers_only";
export function clientSwitchOn(mode?: string | null): boolean {
  return mode !== "off";
}

export type FeatureLifecycle = "proposed" | "beta" | "ga" | "deprecated" | "sunset";

// ─── Back office for business nature (SA-950 piece A) ──────────────────────────────────────
// What KIND of choice a registry row is. Purpose answers one question and never encodes who
// pays (paid-ness stays derived from billing.skus, gate.via and the grant source):
//   business   - it changes how this business takes, hands over, prices or gets paid for orders
//   commercial - a tool, report, integration or allowance the business buys
//   release    - a version of our code (global, never a per-business choice)
// The union below makes the compiler enforce the purpose/category pairs. `allowance` is exactly
// the non-boolean rows (limit and metered); they live in Plan & billing, never in Features.
export const FEATURE_PURPOSE_VALUES = ["business", "commercial", "release"] as const;
export type FeaturePurpose = (typeof FEATURE_PURPOSE_VALUES)[number];

export const FEATURE_BUSINESS_CATEGORY_VALUES = [
  "hand_over",
  "what_it_sells",
  "how_it_gets_paid",
] as const;
export type FeatureBusinessCategory = (typeof FEATURE_BUSINESS_CATEGORY_VALUES)[number];

export const FEATURE_COMMERCIAL_CATEGORY_VALUES = ["office_tools", "allowance"] as const;
export type FeatureCommercialCategory = (typeof FEATURE_COMMERCIAL_CATEGORY_VALUES)[number];

export type FeatureCategory = FeatureBusinessCategory | FeatureCommercialCategory;

export const FEATURE_RELEASE_STAGE_VALUES = ["building", "per_tenant_legacy", "default"] as const;
export type FeatureReleaseStage = (typeof FEATURE_RELEASE_STAGE_VALUES)[number];

/**
 * A release row's life. `endDate` (flip date + 14 days) exists only once the row is `default`;
 * before that the row carries `reviewBy`, the same convention dark gates use. `per_tenant_legacy`
 * names what the three flag.units_* rows really are today; it is count-pinned and shrink-only.
 * `removalIssue` is the board id of the work that removes the row.
 */
export type FeatureRelease =
  | {
      stage: "building" | "per_tenant_legacy";
      introduced: string;
      removalIssue: string;
      reviewBy: string;
    }
  | { stage: "default"; introduced: string; removalIssue: string; endDate: string };

export type FeatureNature =
  | { purpose: "business"; category: FeatureBusinessCategory }
  | { purpose: "commercial"; category: FeatureCommercialCategory }
  | { purpose: "release"; release: FeatureRelease };

/** Present only on a row whose feature does not work end to end yet; `missing` says what is absent. */
export interface FeatureIncomplete {
  missing: string;
  /** One plain sentence for the back-office screen. */
  plain: string;
  /** True: the server refuses a new save of any choice but the fallback or the stored one. */
  refuse?: boolean;
}

export interface FeatureModeOption {
  key: string;
  label: string;
  lifecycle: FeatureLifecycle;
  requires?: string[];
}

export interface FeatureRegistryRow {
  key: string;
  kind: "boolean" | "limit" | "metered";
  area: string;
  label: string;
  description: string;
  lifecycle: FeatureLifecycle;
  internal: boolean;
  /** SA-950 A3: what kind of choice this row is (see FEATURE_PURPOSE_VALUES). */
  purpose: FeaturePurpose;
  /** Absent on a `release` row. */
  category?: FeatureCategory;
  /** Lower-case search terms beyond the label and description ("till", "walk-in"). */
  keywords: string[];
  /** W-1954 A1d on the wire: one plain sentence on what stops working if this is turned off. */
  ifOff?: string;
  /** W-1954 A1d on the wire: the setting a "needs setup" row points to. */
  setupSetting?: string;
  /** Present only when the feature does not work end to end yet. */
  incomplete?: FeatureIncomplete;
  /** Present only on a `release` row. */
  release?: { stage: FeatureReleaseStage };
  gate: {
    via: "RequireAddon" | "RequirePlanFlag" | "guard" | "service" | "none";
    state: "dark" | "enforced" | "none";
  };
  billing: { skus: string[] };
  /** Which path can grant this row (SA-1106 WP7); mirrors `FeatureDef.grant` verbatim. */
  grant: { override: boolean; addonKey?: string; plan: boolean; mode: boolean };
  config?: { fallbackMode: string; modes: FeatureModeOption[] };
  /** Other registry keys this one depends on (B519) — mirrors `FeatureDef.requires` in
   *  apps/api/src/billing/feature-registry.ts verbatim; not to be confused with
   *  `FeatureModeOption.requires` above, a different per-config-mode concept. */
  requires?: { allOf?: string[]; anyOf?: string[] };
}

export interface FeatureModeState {
  value: string;
  effective: string;
  source: "TENANT" | "REGISTRY_DEFAULT";
  allowed: string[];
  blocked: string[];
  /** W-3162: on `invoice_edit_moves_stock` only: how New invoice starts for the business; left out when unread. */
  invoiceStartMode?: InvoiceStartMode;
  /** W-3162: on a write's answer only: saved, but its history entry could not be written. */
  historyNotSaved?: true;
}

/** W-1954 A1: where a row's "on" comes from, in the words the Setup tab prints. */
export const FEATURE_ROW_WHY_VALUES = [
  "plan",
  "addon",
  "override",
  "trial",
  "courtesy",
  "none",
] as const;
export type FeatureRowWhy = (typeof FEATURE_ROW_WHY_VALUES)[number];

/** `not_enforced` = served today because its gate is still dark ("On: included for now"). */
export const FEATURE_ROW_STATE_VALUES = ["on", "off", "needs_setup", "not_enforced"] as const;
export type FeatureRowState = (typeof FEATURE_ROW_STATE_VALUES)[number];

/**
 * The verbs the server allows on a row. GRANT turns a feature on (a GRANT override), DENY turns it off (a
 * DENY override), CLEAR removes the live override, SET_UP opens the mode step. A row that is already served never
 * lists GRANT, so a courtesy-served feature cannot become a permanent free grant.
 */
export const FEATURE_ROW_ACTION_VALUES = ["GRANT", "DENY", "CLEAR", "SET_UP"] as const;
export type FeatureRowAction = (typeof FEATURE_ROW_ACTION_VALUES)[number];

/**
 * W-1954 A1b: one normal way to get a feature the business does not have, from the LIVE published catalog: a plan that
 * includes it, or an extra that grants it. `monthlyPrice` is a 2-decimal string, or null when the catalog gives none.
 */
export interface FeatureRoute {
  kind: "plan" | "extra";
  /** The plan key, or the extra's SKU code. */
  key: string;
  name: string;
  monthlyPrice: string | null;
}

/** W-1954 A1b: what the business's own plan gives for a key, ignoring exceptions and extras ("goes back to what Essentials gives (off)"). */
export interface FeaturePlanGives {
  planKey: string;
  planName: string;
  on: boolean;
}

/** W-1954 A1b: an exception that stopped applying in the last `windows.recentlyEndedDays` days. */
export interface EndedFeatureOverride {
  featureKey: string;
  effect: "GRANT" | "DENY";
  kind: string;
  reason: string;
  /** ISO time it ended: its end date, or the moment it was cleared if that came first. */
  endedAt: string;
  how: "expired" | "cleared";
}

/**
 * W-1954 A1c: how much the admin must confirm before a change set saves. The dry run decides; no client does.
 * `tick` = the bill changes, a paid feature is given free, or the business loses something. `typed` = the business name
 * is typed (a move to a smaller plan only; a feature change set never returns it).
 */
export const FEATURE_CHANGE_CONFIRM_VALUES = ["none", "tick", "typed"] as const;
export type FeatureChangeConfirm = (typeof FEATURE_CHANGE_CONFIRM_VALUES)[number];

/** W-1954 A1c: one thing the business stops having if the set saves. `denied` = turned off, `grant_removed` = a free grant cleared. */
export interface FeatureChangeLost {
  key: string;
  why: "denied" | "grant_removed";
}

/** W-1954 A1c: what moved since the page was read. `EXPIRED` = an exception reached its end date (nobody saved); `CHANGED` = a save. */
export const FEATURE_INPUTS_CHANGED_CAUSE_VALUES = ["EXPIRED", "CHANGED"] as const;
export type FeatureInputsChangedCause = (typeof FEATURE_INPUTS_CHANGED_CAUSE_VALUES)[number];

export interface EffectiveFeature {
  key: string;
  area: string;
  /** What the guards serve (the strict answer, plus the dark-gate courtesy). */
  serving: boolean;
  /** The strict answer: the owner's rule with no courtesy. Differs from `serving` only for a courtesy row or a DENY. */
  resolver: boolean;
  source: FeatureSource;
  detail: {
    overrideId?: string;
    reason?: string;
    kind?: string;
    expiresAt?: string | null;
    sku?: string;
    planKey: string;
    catalogVersionId: string;
    term?: "flag" | "includedSku" | "default" | "courtesy";
    enforced: boolean;
  };
  billing: { charged: boolean; sku?: string };
  mode?: FeatureModeState;
  /** W-1954 A1 row model, set by `GET .../features/effective` (absent on preview rows). `served` = `serving`. */
  served?: boolean;
  state?: FeatureRowState;
  why?: FeatureRowWhy;
  actions?: FeatureRowAction[];
  /** W-1954 A1b: the registry's Find synonyms (lower-case). */
  keywords?: string[];
  /** W-1954 A1b: the normal routes to this feature, cheapest paid first; empty when no catalog is published. */
  includedIn?: FeatureRoute[];
  /** W-1954 A1b: null when the plan or catalog cannot be read. */
  planGives?: FeaturePlanGives | null;
}

/** `GET /platform-admin/tenants/:id/features/effective` response shape (brief A) — a wrapper
 *  object, not a bare array. */
export interface TenantEffectiveFeaturesResponse {
  effective: EffectiveFeature[];
  /** The hash a save sends back as `expected` (W-1954 A2c reads it with the rows). */
  inputsHash?: string;
  /** W-1954 A1b: exceptions that ended within `windows.recentlyEndedDays`, newest first. */
  recentlyEnded?: EndedFeatureOverride[];
  /** W-1954 A1b: the two windows the screen counts in days; one constant each on the server. */
  windows?: { recentlyEndedDays: number; endingSoonDays: number };
}

export interface TenantFeaturesResponse {
  /** Business profiles 1A: the derived capability answers; clients read these, never raw modes. */
  capabilities: TenantCapabilities;
  /** The old enforcement path's verdict, per key that path actually covers — byte-identical
   *  to `getSubscription().flags` (same gateVia filter, PREPIN, dark courtesy, and LITE). */
  served: string[];
  /** The shadow resolver's own verdict for every FEATURE_REGISTRY key — informational only;
   *  `served` is what's actually enforced while entitlements.mode is "shadow". */
  resolver: Record<string, boolean>;
  /**
   * Feature modes plus (SA-138) the TENANT-scope effective value of every policy registry key
   * that allows TENANT scope. A policy value rides here as an `enum` value verbatim (`"amend"`)
   * or, for `money`/`set`, as its JSON text (`"null"`, `"250"`,
   * `'["originalPrice","discount","msrp"]'`). A missing key or an unparseable value means
   * "today's behaviour" (the registry default). Customer/category-scope values never ride here.
   */
  modes: Record<string, string>;
  catalogVersionId: string;
  computedAt: string;
}

export interface FeatureDiffRow {
  id: string;
  tenantId: string;
  featureKey: string;
  before: boolean;
  after: boolean;
  source: FeatureSource;
  firstSeenAt: string;
  lastSeenAt: string;
  count: number;
  explainedAt?: string | null;
  explanation?: string | null;
}

export interface FeaturePreviewRequest {
  planKey?: string;
  overrides?: {
    featureKey: string;
    effect: "GRANT" | "DENY";
    kind?: string;
    reason: string;
    expiresAt?: string | null;
  }[];
  modes?: Record<string, string>;
}

/** What a plan-move preview does not show. Clients map the code to words; the server sends no text. */
export type PreviewOmission = "limits" | "price";

export interface FeaturePreviewResponse {
  before: EffectiveFeature[];
  after: EffectiveFeature[];
  /** Keys whose `serving` or strict answer moves. A superset of the keys that gain or lose service. */
  changed: string[];
  /** Keys that stay on after the change (courtesy) but would go when their dark gate is enforced. */
  laterLost?: string[];
  /** Keys the request turns off (DENY) although the business is billed for them: the charge continues (FG-1 WP4). */
  stillBilled?: string[];
  /** What this preview leaves out (a plan move leaves out customer limits and monthly price). */
  omitted?: PreviewOmission[];
}
