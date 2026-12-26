import type { EffectiveFeature, EndedFeatureOverride, FeatureRegistryRow } from "@routeflow/types";
import type { TenantPricingResponse } from "@/lib/api/platform-pricing";

/** The template read: the matched preset's label, or null when this business matches none. */
export interface SetupTemplate {
  label: string | null;
  configured: boolean;
}

/** Everything the Setup shell reads for one business. The web prints these answers; it computes no money. */
export interface SetupSnapshot {
  effective: EffectiveFeature[];
  registry: FeatureRegistryRow[];
  /** Exceptions that ended in the last 30 days (server list, newest first). */
  recentlyEnded: EndedFeatureOverride[];
  pricing: TenantPricingResponse;
  /** What a save sends back as `expected`; null when the server gave none (the review cannot save then). */
  inputsHash: string | null;
  /** The server's ending-soon window in days (G6: one constant, on the server). */
  endingSoonDays: number | null;
  /** null = the template read failed: the Settings value is left out, never guessed. */
  template: SetupTemplate | null;
}

/** What the page already knows about the business; the shell reads nothing else from it. */
export interface SetupTenant {
  tenantId: string;
  tenantName: string;
  planKey: string;
  trialEndsAt: string | null;
}

export interface SetupFacts {
  planName: string;
  /** What the server bills each month (its resolved price: the special price when one is set), null when it has none. Never labelled "plan price". */
  eachMonth: string | null;
  /** The override the server holds, null when the business pays the plan's normal price. */
  specialPrice: string | null;
  /** "$100.00 a month for Growth, not used on Scale": a special price kept for another plan. */
  keptPrice: string | null;
  /** "Jan 3, 2027" while on a trial. */
  trialEnds: string | null;
  /** Labels of extras the business is charged for. */
  extras: string[];
  featuresOn: number;
  featuresTotal: number;
  exceptions: { count: number; endingThisWeek: number };
  nextStep: string | null;
  /** Section-list value for Plan and price: "Growth · $99.00". */
  planValue: string;
  /** Section-list value for Settings, null when the read failed. */
  settingsValue: string | null;
}

export type SetupSectionKey = "plan" | "features" | "settings";
