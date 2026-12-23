// Every beta-pipeline knob, one line of reason each (decision 2026-12-05 beta pipeline, plan-w1504).

/** A PR head needs a beta only when it changes what a person sees. */
export const UI_GLOBS = [
  "apps/web/app/**",
  "apps/web/components/**",
  "apps/web/lib/**/*.tsx",
  "packages/ui/**",
  "apps/web/public/site/**",
  "**/*.css",
];
/** Hosts that may run betas. Unknown hosts are refused too. */
export const BETA_HOSTS = {
  "mac-mini": { role: "primary" },
  "r2-a": { role: "backup", minAgeMin: 30 }, // takes a PR only when the primary has left it this long
  macbook: { role: "refused" },
};
/** The "screens" review tier: two distinct readers before a beta is spent (owner review tiers, 12-05). */
export const BETA_MIN_V = 2;
/** Owner rule 12-05: betas are judged on Haiku or Sonnet, never Opus. */
export const BETA_JUDGE_MODEL = "claude-sonnet-5-5";
export const BETA_WIDTHS = [1440, 768, 390]; // desktop, tablet, phone
export const CLAIM_TTL_MIN = 90; // a claim older than this returns to the queue
/** The one address a tick serves the web app on; the platform-admin persona signs in nowhere else. */
export const BETA_BASE_URL = "http://localhost:3001";
export const BETA_MAX_ROWS = 15; // one stack, one tick: bound the capture and the judge's pictures
export const LABELS = {
  queued: "needs-beta",
  running: "beta-running:",
  missing: "beta-rows-missing",
};
/**
 * W-1816 / W-2348: a row's `"login"` names a persona. `tenant` is the workspace (approved test tenants only). With no `user`
 * the row signs in as the default e2e_admin; with `user` + `passConst` it signs in as that seeded user, the password read at
 * run time from the const named `passConst` in apps/api/scripts/e2e-seed.js (never written here). Add a persona = add an entry.
 * W-2570: `platformAdmin` has no tenant: it signs in on /admin-login as the local-only super-admin (`npm run local:sa`).
 */
export const BETA_LOGINS = {
  pastdue: { tenant: "e2e-pastdue" },
  carrierOnly: { tenant: "e2e-carrier" }, // W-2423: ships by carrier, no fleet add-on; local database only
  invoiceLed: { tenant: "e2e-invoiceled" }, // W-2602: sent invoices move stock; local database only
  pricingOff: {
    tenant: "e2e-routeflow",
    user: "e2e_pricing_off",
    passConst: "PRICING_OFF_PASSWORD",
  },
  financeOff: {
    tenant: "e2e-routeflow",
    user: "e2e_finance_off",
    passConst: "FINANCE_OFF_PASSWORD",
  },
  platformAdmin: { platformAdmin: true },
};
export const REPO = "najathakram/routeflow";
