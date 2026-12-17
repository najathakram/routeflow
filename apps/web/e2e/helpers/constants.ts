/**
 * Shared test constants — credentials and tenant slug.
 * Operator/customer values come from the e2e seed applied to the e2e-routeflow tenant.
 * Override PLAYWRIGHT_TENANT_SLUG env var if you use a different seed tenant.
 *
 * Super-admin credentials are NEVER hardcoded — set PLAYWRIGHT_SA_USERNAME /
 * PLAYWRIGHT_SA_PASSWORD in the environment; super-admin specs skip when absent.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

// Only approved test tenants may be targeted by e2e — never a live client tenant.
export const TENANT_SLUG: string = assertTestTenant(
  process.env.PLAYWRIGHT_TENANT_SLUG ?? "e2e-routeflow",
  "playwright e2e",
);

// B449 fix-round finding 3: `qa-lite` is a standing LITE-plan tenant, seeded by
// apps/api/scripts/e2e-seed.js alongside e2e-routeflow — so a LITE-plan spec
// (48-lite-locked-route-ux.spec.ts) no longer self-skips when this env var is
// unset locally. Override PLAYWRIGHT_LITE_TENANT_SLUG for a post-deploy run
// against a differently-named LITE tenant.
export const LITE_TENANT_SLUG: string = assertTestTenant(
  process.env.PLAYWRIGHT_LITE_TENANT_SLUG ?? "qa-lite",
  "playwright e2e (lite)",
);

export const CREDENTIALS = {
  superAdmin: {
    username: process.env.PLAYWRIGHT_SA_USERNAME ?? "",
    password: process.env.PLAYWRIGHT_SA_PASSWORD ?? "",
  },
  operator: { username: "admin", password: "Admin@123" },
  customer: { username: "harbor_cafe", password: "Customer1!" },
  tenantAdmin: { username: "e2e_admin", password: "TenantAdmin1!" },
  // Dedicated identity for the spec that revokes /auth/sessions rows server-side (L-050) — never
  // the shared operator/tenant-admin above, which every storageState: operator.json project
  // also loads. Seeded by apps/api/scripts/e2e-seed.js.
  sessionsOp: { username: "e2e_sessions_op", password: "Sessions1!" },
  // Approved buyer (BUYER role, email login): ACTIVE-linked to a dedicated customer on the
  // e2e-routeflow tenant so it can reach the order call — a self-registered buyer has no seller
  // link. Seeded by apps/api/scripts/e2e-seed.js ONLY on a local database (a LOCAL THROWAWAY
  // password by design; the seed refuses any non-local target); auth.setup.ts logs it in (no
  // registration) and skips on a non-local base URL.
  buyer: { email: "e2e_buyer@e2e-routeflow.test", password: "BuyerPortal1!" },
} as const;

/** True when super-admin credentials are provided via env (super-admin specs skip otherwise). */
export const HAS_SUPER_ADMIN_CREDS =
  CREDENTIALS.superAdmin.username.length > 0 && CREDENTIALS.superAdmin.password.length > 0;

/**
 * False only when global.setup skipped the seed: a CI run with neither E2E_SEED_DATABASE_URL nor DATABASE_URL
 * (the nightly against production). Fixture-dependent specs skip with SEED_SKIP_REASON then. Local and PR CI
 * runs have a DB URL (or no CI flag), so they are unchanged. Mirrors the check in setup/global.setup.ts.
 */
export const HAS_E2E_SEED =
  process.env.SKIP_E2E_SEED === "true" || // the operator says the tenant is already seeded
  process.env.CI !== "true" ||
  [process.env.E2E_SEED_DATABASE_URL, process.env.DATABASE_URL].some((v) => !!v && v.trim() !== "");
export const SEED_SKIP_REASON =
  "e2e seed did not run (no E2E_SEED_DATABASE_URL in CI): fixture rows are missing";

// A unique-enough email for the buyer register test (timestamp suffix)
export function uniqueBuyerEmail(): string {
  return `e2e_buyer_${Date.now()}@example.com`;
}

// Re-exported so the e2e setup can skip non-local targets (unit-tested in lib/local-url.test.ts).
export { isLocalUrl } from "../../lib/local-url";
