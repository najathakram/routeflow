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
export const BETA_MAX_ROWS = 15; // one stack, one tick: bound the capture and the judge's pictures
export const LABELS = {
  queued: "needs-beta",
  running: "beta-running:",
  missing: "beta-rows-missing",
};
/** W-1816: a row's `"login"` names a workspace to sign in to (same e2e_admin credentials; each tenant is seeded by e2e-seed.js). Approved test tenants only. */
export const BETA_LOGINS = { pastdue: "e2e-pastdue" };
export const REPO = "najathakram/routeflow";
