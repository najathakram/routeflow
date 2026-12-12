/**
 * W-1954 A1 ratchet: no NEW direct injector of `EntitlementsService`.
 *
 * `EntitlementAuthority` is the one evaluation point for "does this business hold this feature" (and the one cache
 * helper); the per-caller move off `EntitlementsService` is its own later train. Until then the set of classes that
 * take it in a constructor may only shrink. A new service that needs a feature verdict injects `EntitlementAuthority`.
 *
 * Predicate: a non-spec file under apps/api/src with a constructor parameter property typed `EntitlementsService`
 * (comments removed). The list below is the base set at origin/master 3c4cfecb36, 25 files; removing a name is the only
 * edit this spec accepts without a ruling.
 */
import * as fs from "fs";
import * as path from "path";

const SRC_ROOT = path.resolve(__dirname, "..");

export const ALLOWED_ENTITLEMENTS_INJECTORS: readonly string[] = [
  "auth/apple-oauth.service.ts",
  "auth/auth.service.ts",
  "auth/google-oauth.service.ts",
  "billing/addon-access.ts",
  "billing/addon.guard.ts",
  "billing/addon.service.ts",
  "billing/billing-cron.service.ts",
  "billing/entitlement-authority.service.ts",
  "billing/entitlement-sweep.service.ts",
  "billing/feature-config.service.ts",
  "billing/feature-override-review.job.ts",
  "billing/feature-preview.service.ts",
  "billing/feature-resolver.service.ts",
  "billing/meter.service.ts",
  "billing/plan-flag.guard.ts",
  "billing/subscription-mutation.service.ts",
  "billing/subscription.service.ts",
  "estimates/estimates.service.ts",
  "import/import-requirement-labels.ts",
  "invoices/invoices.service.ts",
  "platform-admin/platform-admin.service.ts",
  "products/products.service.ts",
  "recurring-invoices/recurring-invoices.service.ts",
  "sales-agents/commission-engine.service.ts",
  "sales-agents/commission-reconciliation.service.ts",
];

const INJECTOR = /\b(?:private|protected|public)\s+(?:readonly\s+)?\w+\s*:\s*EntitlementsService\b/;

export function injectsEntitlementsService(source: string): boolean {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  return INJECTOR.test(code);
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) out.push(full);
  }
  return out;
}

describe("entitlements injector ratchet (W-1954 A1)", () => {
  it("no new direct EntitlementsService injector", () => {
    const found = walk(SRC_ROOT)
      .filter((f) => !f.includes(`${path.sep}testing${path.sep}`))
      .filter((f) => injectsEntitlementsService(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC_ROOT, f).split(path.sep).join("/"))
      .sort();
    const added = found.filter((f) => !ALLOWED_ENTITLEMENTS_INJECTORS.includes(f));
    expect(added).toEqual([]);
  });

  it("every allow-listed injector still injects it (the list only shrinks)", () => {
    const stale = ALLOWED_ENTITLEMENTS_INJECTORS.filter(
      (f) => !injectsEntitlementsService(fs.readFileSync(path.join(SRC_ROOT, f), "utf8")),
    );
    expect(stale).toEqual([]);
  });

  it("the predicate catches a fixture injector and ignores a comment", () => {
    expect(
      injectsEntitlementsService("constructor(private readonly ent: EntitlementsService) {}"),
    ).toBe(true);
    expect(injectsEntitlementsService("// private readonly ent: EntitlementsService")).toBe(false);
    expect(
      injectsEntitlementsService("constructor(private readonly a: EntitlementAuthority) {}"),
    ).toBe(false);
  });
});
