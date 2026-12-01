/**
 * P6: which Playwright projects a run includes, picked by `E2E_SUITE`.
 *
 *   E2E_SUITE=app        every project except the marketing-site ones. ci.yml's after-deploy `e2e`
 *                        job and post-deploy.yml use it, so the after-deploy report is app health only.
 *   E2E_SUITE=marketing  only the marketing-site projects (signed out, no setup dependency). The
 *                        nightly workflow `e2e-marketing-nightly.yml` uses it.
 *   unset or empty       every project, as before (local lanes and ad-hoc runs are unchanged).
 *
 * Any other value is refused, so a typo never quietly runs everything (or nothing).
 */
export const E2E_SUITES = ["app", "marketing"] as const;
export type E2ESuite = (typeof E2E_SUITES)[number];

/**
 * The signed-out marketing-site projects in playwright.config.ts. A new marketing spec joins one of
 * these projects (site-waves takes new NN-site-w* files); lib/e2e-suites.test.ts fails if a
 * marketing spec the config runs is outside them.
 */
export const MARKETING_PROJECTS = Object.freeze([
  "marketing",
  "site-proof",
  "site-type-alignment",
  "site-speed",
  "site-waves",
]);

/**
 * Marketing projects that exist only on the local lane (isLocalOnlyLane). site-proof-wheel (spec
 * 84) takes about 16 minutes, so it never runs against the deployment; it still leaves the app suite.
 */
export const MARKETING_LOCAL_ONLY = Object.freeze(["site-proof-wheel"]);

export function suiteFromEnv(env: Record<string, string | undefined>): E2ESuite | undefined {
  const raw = env.E2E_SUITE?.trim();
  if (!raw) return undefined;
  if ((E2E_SUITES as readonly string[]).includes(raw)) return raw as E2ESuite;
  throw new Error(`E2E_SUITE must be one of ${E2E_SUITES.join(", ")} (or unset); got "${raw}"`);
}

export function selectSuite<T extends { name?: string }>(
  projects: T[],
  suite: E2ESuite | undefined,
): T[] {
  if (!suite) return projects;
  const isMarketing = (p: T) =>
    MARKETING_PROJECTS.includes(p.name ?? "") || MARKETING_LOCAL_ONLY.includes(p.name ?? "");
  if (suite === "app") return projects.filter((p) => !isMarketing(p));
  const missing = MARKETING_PROJECTS.filter((n) => !projects.some((p) => p.name === n));
  if (missing.length) {
    throw new Error(
      `E2E_SUITE=marketing: no project named ${missing.join(", ")} in playwright.config.ts`,
    );
  }
  return projects.filter(isMarketing);
}
