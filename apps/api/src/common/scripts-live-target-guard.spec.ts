/**
 * Row 195 / SA-756r — structural pin: every script that can WRITE to a database goes through the
 * live-target guard, or is on the exempt list below with a reason.
 *
 * In scope: any file under apps/api/scripts/, scripts/ (repo root) or apps/api/prisma/*.ts that
 * imports `pg` / `@prisma/client` or names `PrismaClient` / `resolveDatabaseUrl`, or imports (by a
 * relative path) a file that is itself in scope. Each in-scope file must contain a REAL CALL to
 * `assertWritableTenant(`, `filterWritableTenants(` or (SQL writers) `protectedTenantIds(` — found on the parsed AST, so a name in a
 * comment or a string does not count — or be listed in EXEMPT. A new DB script that does neither is a
 * red build, never a silently-unguarded writer.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript";

const API_DIR = path.resolve(__dirname, "../..");
const REPO_ROOT = path.resolve(API_DIR, "../..");

// protectedTenantIds feeds the SQL exclusion (`AND "tenantId" <> ALL($1::text[])`) of row-level writers.
// assertNoLiveProtectedTenants is the destructive local scripts' tunnel-proof refusal.
const GUARD_CALLS = new Set([
  "assertWritableTenant",
  "filterWritableTenants",
  "protectedTenantIds",
  "assertNoLiveProtectedTenants",
]);
const DB_MODULES = [
  /^pg$/,
  /(^|\/)node_modules\/pg$/,
  /^@prisma\/client$/,
  /node_modules\/@prisma\/client$/,
];
const DB_IDENTIFIERS = new Set(["PrismaClient", "resolveDatabaseUrl"]);

export const EXEMPT_REASONS = [
  "local-only", // productionGuard refuses any non-local target before the first connection
  "test-slug-only", // assertTestTenant / isTestTenant is the only way a target is chosen
  "read-only", // no INSERT/UPDATE/DELETE/DDL/$executeRaw/prisma write
  "schema-only", // DDL / migrations / RLS, no tenant rows
  "global-catalog", // writes only tenant-less reference tables
  "platform-users", // writes only platform/global User rows
  "not-a-db-client", // no database client of its own
  "retired-stub", // refuses to run
  "house-tenant", // the platform's own house tenant
  "localhost-url", // hardcoded localhost URL
  "guard-lib", // the guard libraries themselves
] as const;
type Reason = (typeof EXEMPT_REASONS)[number];

/** path (relative to the repo root, forward slashes) -> reason. */
const EXEMPT: Record<string, Reason> = {
  "apps/api/scripts/create-super-admin.js": "platform-users",
  "apps/api/scripts/pdf-render-smoke.mjs": "not-a-db-client",
  "apps/api/prisma/publish-plan-catalog-v10.ts": "global-catalog",
  "apps/api/prisma/publish-plan-catalog-v11.ts": "global-catalog",
  "apps/api/prisma/publish-plan-catalog-v12.ts": "global-catalog",
  "apps/api/prisma/publish-plan-catalog-v13.ts": "global-catalog",
  "apps/api/prisma/publish-plan-catalog-v13-1.ts": "global-catalog",
  "apps/api/prisma/publish-plan-catalog-v8.ts": "global-catalog",
  "apps/api/prisma/publish-plan-catalog-v9.ts": "global-catalog",
  "apps/api/prisma/report-product-barcode-conflicts.ts": "read-only",
  "apps/api/prisma/report-variant-tier-drift.ts": "read-only",
  "apps/api/prisma/seed-expenses.ts": "global-catalog",
  "apps/api/prisma/seed-legacy-products.ts": "read-only",
  "apps/api/prisma/seed-parity-buyer.ts": "test-slug-only",
  "apps/api/prisma/seed.ts": "test-slug-only",
  "apps/api/scripts/apply-rls.js": "schema-only",
  "apps/api/scripts/audit-buyer-verification-grandfather.mjs": "read-only",
  "apps/api/scripts/audit-release-check.ts": "read-only",
  "apps/api/scripts/audit-tenant-entitlements.mjs": "read-only",
  "apps/api/scripts/backup-production.mjs": "read-only",
  // An HTTP client of the platform-admin routes: no database client of its own. Its applyGate runs the guard
  // (assertWritableTenant) through lib/billing-catchup-core.cjs.
  "apps/api/scripts/billing-catchup.mjs": "not-a-db-client",
  "apps/api/scripts/bootstrap-house-tenant.mjs": "house-tenant",
  "apps/api/scripts/check-customer-tenants.js": "read-only",
  "apps/api/scripts/check-discrepancies.js": "read-only",
  "apps/api/scripts/check-tenant-logo.js": "read-only",
  "apps/api/scripts/census-base-label-row621.mjs": "read-only",
  "apps/api/scripts/census-operator-deny-lists-w1496.mjs": "read-only", // W-1496 T3a R8: counts only, default_transaction_read_only = on, each query READ ONLY then ROLLBACK
  "apps/api/scripts/census-partial-invoice-unbooked-sa962.mjs": "read-only", // SA-962 G5 / A-1: counts only, default_transaction_read_only = on, each query READ ONLY then ROLLBACK
  "apps/api/scripts/census-standard-return-holds-b1623.mjs": "read-only", // B1623 box 2: counts only, default_transaction_read_only = on, each query READ ONLY then ROLLBACK
  "apps/api/scripts/census-stored-line-pack-sa1097.mjs": "read-only", // W-867 SA-1097: counts only, BEGIN READ ONLY then ROLLBACK, statement_timeout set
  "apps/api/scripts/data-questions-report.mjs": "read-only",
  "apps/api/scripts/demo-bookings.mjs": "global-catalog",
  "apps/api/scripts/demo-seed.js": "test-slug-only",
  "apps/api/scripts/demo-verify.js": "read-only",
  "apps/api/scripts/e2e-seed.js": "test-slug-only",
  "apps/api/scripts/finance-audit.js": "read-only",
  "apps/api/scripts/census-pricing-off-w2234.mjs": "read-only", // W-2357: counts only, runs through lib/count-report.mjs (read-only session, each query READ ONLY then ROLLBACK)
  "apps/api/scripts/lib/count-report.mjs": "read-only", // W-2357: default_transaction_read_only = on confirmed with SHOW, each query READ ONLY then ROLLBACK
  "apps/api/scripts/report-b1522-l2-standalone-methods.mjs": "read-only", // W-2357: counts only, runs through lib/count-report.mjs
  "apps/api/scripts/lib/live-target-guard.cjs": "guard-lib",
  "apps/api/scripts/lib/railway-db-url.mjs": "not-a-db-client",
  "apps/api/scripts/lib/report-db-url.mjs": "not-a-db-client",
  "apps/api/scripts/link-google.js": "platform-users",
  "apps/api/scripts/order-invoice-divergence-report.mjs": "read-only",
  "apps/api/scripts/prod-migrate-resolve.mjs": "schema-only",
  "apps/api/scripts/prod-migrate.mjs": "schema-only",
  "apps/api/scripts/prod-readonly-audit.mjs": "read-only",
  "apps/api/scripts/purge-live-svg-xss.js": "test-slug-only",
  "apps/api/scripts/purge-xss-customer-names.js": "test-slug-only",
  "apps/api/scripts/qa-deep-audit-cleanup.js": "test-slug-only",
  "apps/api/scripts/qa-multi-seller.js": "test-slug-only",
  "apps/api/scripts/repair-costing.mjs": "read-only",
  "apps/api/scripts/report-2179-insights-scale.mjs": "read-only",
  "apps/api/scripts/report-2201-commission-sync-drift.mjs": "read-only",
  "apps/api/scripts/report-2392-taxed-nsf-lines.mjs": "read-only",
  "apps/api/scripts/report-2520-first-overdue-sweep.mjs": "read-only",
  "apps/api/scripts/report-477-sub-without-customer.mjs": "read-only",
  "apps/api/scripts/report-w3458-average-cost-changes.mjs": "read-only", // W-3458: SELECT only, default_transaction_read_only = on
  "apps/api/scripts/report-2533-product-image-keys.mjs": "read-only",
  "apps/api/scripts/report-2542-pod-keys.mjs": "read-only",
  "apps/api/scripts/report-addon-comp-candidates.mjs": "read-only",
  "apps/api/scripts/report-noop-addons.mjs": "read-only", // SA-1099 WP5 (R23): SELECT only, default_transaction_read_only = on
  "apps/api/scripts/report-p5-gates.mjs": "read-only", // R-1711 gates: SELECT only, read-only session and transaction, rolled back
  "apps/api/scripts/report-addon-default-grant-flip.mjs": "read-only",
  "apps/api/scripts/report-addon-gate-blast-radius.mjs": "read-only",
  "apps/api/scripts/report-credit-limit-readiness.mjs": "read-only", // W-1963 C0: SELECT only, default_transaction_read_only = on, counts only
  "apps/api/scripts/report-billing-pause-blast-radius.mjs": "read-only",
  "apps/api/scripts/report-bookkeeping-month-shift-census.mjs": "read-only",
  "apps/api/scripts/report-operator-account-blast-radius.mjs": "read-only",
  "apps/api/scripts/report-portal-invite-census.mjs": "read-only", // row 633: SELECT only, default_transaction_read_only = on
  "apps/api/scripts/report-b1043-stale-tax-state.mjs": "read-only",
  "apps/api/scripts/report-b1371-seat-counts.mjs": "read-only", // B1371 M1: SELECT only, default_transaction_read_only = on
  "apps/api/scripts/report-a4-credit-reversal-census.mjs": "read-only", // SA-1042 A-4 G5: SELECT only, default_transaction_read_only = on
  "apps/api/scripts/report-sa1091-order-bound-census.mjs": "read-only", // SA-1091 piece 1: counts only, default_transaction_read_only = on, ROLLBACK
  "apps/api/scripts/report-low-stock-digest.mjs": "read-only", // ops 545: counts only, default_transaction_read_only = on, ROLLBACK
  "apps/api/scripts/find-out-of-step-invoices.mjs": "read-only", // B1659 PR-D: ids and reasons only, runReadOnly (read-only session + tx, ROLLBACK), no --apply
  "apps/api/scripts/report-out-of-step-detail.mjs": "read-only", // B1659 owner report: SELECT only, READ ONLY tx + default_transaction_read_only = on, ROLLBACK, no --apply, target guard
  "apps/api/scripts/report-b297-netting-census.mjs": "read-only",
  "apps/api/scripts/report-corrected-units-sheet.mjs": "read-only", // SA-1088: SELECT only, default_transaction_read_only = on + READ ONLY tx, ROLLBACK, source-scan pinned
  "apps/api/scripts/report-b297-trio-sizing.mjs": "read-only",
  "apps/api/scripts/report-b2187-subscription-period-census.mjs": "read-only",
  "apps/api/scripts/report-b2188-duplicate-addon-rows.mjs": "read-only",
  "apps/api/scripts/report-b2197-issuedate-time-component.mjs": "read-only",
  "apps/api/scripts/report-standard-refund-tax-shortfall.mjs": "read-only",
  "apps/api/scripts/report-b2230-unit-lines-without-boxes.mjs": "read-only",
  "apps/api/scripts/report-b2436-stripe-missing-sub.mjs": "read-only",
  "apps/api/scripts/report-b1281-superseded-checkouts.mjs": "read-only", // SA-1103 (c): SELECT only, default_transaction_read_only = on, Stripe list calls only (spec-pinned)
  "apps/api/scripts/report-cross-tenant-refs.mjs": "read-only", // 681: SELECT COUNT(*) only, default_transaction_read_only = on
  "apps/api/scripts/report-b673-next-delivery-overcharge.mjs": "read-only",
  "apps/api/scripts/report-b861-numbering-config.mjs": "read-only",
  "apps/api/scripts/report-b894-prorate-counts.mjs": "read-only",
  "apps/api/scripts/report-b949-source-deleted-applications.mjs": "read-only",
  "apps/api/scripts/report-buyer-split-mismatch.mjs": "read-only",
  "apps/api/scripts/report-b961-already-returned-inline.mjs": "read-only",
  "apps/api/scripts/report-b965-mixed-unit-returns.mjs": "read-only",
  "apps/api/scripts/report-escaped-entities.mjs": "read-only",
  "apps/api/scripts/report-orphaned-delivery-evidence.mjs": "read-only", // SA-842 §5: SELECT/SHOW in a READ ONLY tx
  "apps/api/scripts/report-orphaned-order-docs-b1053.mjs": "read-only",
  "apps/api/scripts/report-profile-grant-overrides.mjs": "read-only",
  "apps/api/scripts/report-receiving-unit-drift.mjs": "read-only",
  "apps/api/scripts/report-recurring-boxed-template-qty.mjs": "read-only",
  "apps/api/scripts/report-exempt-orders-taxed.mjs": "read-only",
  "apps/api/scripts/report-b1461-stale-draft-tax.mjs": "read-only",
  "apps/api/scripts/report-b1607-written-off-ledger-drift.mjs": "read-only",
  "apps/api/scripts/report-k2b-kept-credit-voids.mjs": "read-only",
  "apps/api/scripts/report-import-orphan-tenant-link.mjs": "read-only",
  "apps/api/scripts/report-if3b-opening-readiness.mjs": "read-only", // IF-3b-PR0: counts only, READ ONLY tx, ROLLBACK
  "apps/api/scripts/report-plaintext-secrets.mjs": "read-only",
  "apps/api/scripts/report-order-discounts.mjs": "read-only",
  "apps/api/scripts/report-read-only-sellers-with-buyers.mjs": "read-only",
  "apps/api/scripts/units-legacy-parent-census.mjs": "read-only",
  "apps/api/scripts/sitting-s1295-1-check.mjs": "read-only",
  "apps/api/scripts/report-rf-invoice-calendar-census.mjs": "read-only",
  "apps/api/scripts/report-rf-invoice-zero-rows.mjs": "read-only",
  "apps/api/scripts/report-suspended-stamp-census.mjs": "read-only", // counts only, default_transaction_read_only = on + READ ONLY tx
  "apps/api/scripts/report-tenant-timezone-census.mjs": "read-only",
  "apps/api/scripts/report-train4-damage.mjs": "read-only",
  "apps/api/scripts/report-unsafe-customer-names.mjs": "read-only",
  "apps/api/scripts/report-variant-name-prefix.mjs": "read-only",
  "apps/api/scripts/sa077-split-qty-consistency.mjs": "read-only",
  "apps/api/scripts/sales-facts-timing.ts": "local-only",
  "apps/api/scripts/sales-gap-analysis.js": "read-only",
  "apps/api/scripts/schema-drift.mjs": "read-only",
  "apps/api/scripts/scrub-demo-contacts.mjs": "test-slug-only",
  "apps/api/scripts/seed-marketing-screenshot-products.js": "local-only",
  "apps/api/scripts/seed-test-catalog.js": "test-slug-only",
  "apps/api/scripts/stock-ledger-gap.mjs": "read-only",
  "apps/api/scripts/report-sa740-walkin-return-source.mjs": "read-only",
  "apps/api/scripts/report-sitting4-sizing.mjs": "read-only", // SA-772 §4 step 5 + SA-814 §3 C1-C4
  "apps/api/scripts/report-640-restored-grants.mjs": "read-only", // row 640 census: read-only counts, no writes
  "apps/api/scripts/report-order-taxrate-census.mjs": "read-only", // T15 / SA-761 Order.taxRate census: counts only
  "apps/api/scripts/lib/dry-run-report.mjs": "read-only", // W-2168/W-2158: read-only session, readers name no write verb
  "apps/api/scripts/report-w2158-advance-pairs.mjs": "read-only", // W-2158 dry run, writes nothing
  "apps/api/scripts/report-w2168-remainder-invoices.mjs": "read-only", // W-2168 dry run, writes nothing
  "apps/api/scripts/t6-backfill-census.mjs": "read-only",
  "apps/api/scripts/t6-drop-guards.mjs": "schema-only",
  "apps/api/scripts/t6-null-census.mjs": "read-only",
  "apps/api/scripts/t6-null-rows-report.mjs": "read-only",
  "apps/api/scripts/tidy-regulated-categories.mjs": "test-slug-only",
  "apps/api/scripts/ux-audit-seed.js": "test-slug-only",
  // In scope only through merge-desk.mjs's import (the never-merge list, R-751); it reads and writes
  // GitHub PR state through gh, never a database.
  "scripts/ci/refresh-merge-refs.mjs": "not-a-db-client",
  "scripts/data-integrity-report.mjs": "read-only",
  "scripts/f07-conservation-report.mjs": "read-only",
  // Computed import() loads only the risk-path classifier; its one write is a markdown report file.
  "scripts/factory-scoreboard.mjs": "not-a-db-client",
  // In scope only through review-tier.mjs's import (directly, or via merge-desk.mjs); the fleet merge
  // desk reads gh and git, never a database.
  "scripts/fleet/merge-desk.mjs": "not-a-db-client",
  "scripts/fleet/replay-tier.mjs": "not-a-db-client",
  // The DB-spec lane runner: creates and drops only its own rf_dbspec_* databases on the local compose
  // Postgres (SPEC_DB_PATTERN enforced), never a tenant table.
  "scripts/local-db-specs.mjs": "local-only",
  "scripts/local-super-admin.mjs": "local-only",
  // P-64: refuses any non-local DB and NODE_ENV=production, and calls assertTestTenant("test") first.
  "scripts/perf/seed-catalog-5k.mjs": "local-only",
  // In scope only through risk-class.mjs's computed import(); it reads git and prints a line count.
  "scripts/pr-size.mjs": "not-a-db-client",
  "scripts/repair-integrity.mjs": "retired-stub",
  "scripts/report-f25-licence-dates.mjs": "read-only",
  // In scope only through risk-class.mjs's computed import(); it reads git and prints a review tier.
  "scripts/review-tier.mjs": "not-a-db-client",
  // Computed import() loads only the base ref's risk-path rules from a tmpdir copy; it reads git, nothing else.
  "scripts/risk-class.mjs": "not-a-db-client",
  "scripts/rls-preflight.mjs": "read-only",
};

type Analysis = { inScope: boolean; hasGuardCall: boolean; relativeImports: string[] };

export function analyze(fileName: string, text: string): Analysis {
  const kind = /\.(m|c)?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const specifiers: string[] = [];
  let usesDbIdentifier = false;
  // A computed require()/import() path (e.g. require(path.join(...))) hides which module is loaded,
  // so the file cannot be proven DB-free: it is treated as in scope.
  let usesComputedLoad = false;
  let hasGuardCall = false;

  // Names that load modules: `require`, plus any const bound to `createRequire(...)` (`const req =
  // createRequire(import.meta.url); req("pg")`). Collected first so a use before its declaration in
  // the walk order still resolves.
  const loaders = new Set<string>(["require"]);
  const isCreateRequire = (n: ts.Node): boolean =>
    ts.isCallExpression(n) &&
    ((ts.isIdentifier(n.expression) && n.expression.text === "createRequire") ||
      (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "createRequire"));
  const collect = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isCreateRequire(node.initializer)
    )
      loaders.add(node.name.text);
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
      specifiers.push(node.moduleSpecifier.text);
    // `export { x } from "m"` / `export * from "m"` load the module too.
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      specifiers.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isLoad =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && loaders.has(callee.text)) ||
        // createRequire(import.meta.url)("pg"): the callee is itself a createRequire(...) call.
        isCreateRequire(callee);
      if (isLoad && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]))
        specifiers.push(node.arguments[0].text);
      else if (isLoad) usesComputedLoad = true;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (GUARD_CALLS.has(name)) hasGuardCall = true;
    }
    if (ts.isIdentifier(node) && DB_IDENTIFIERS.has(node.text)) usesDbIdentifier = true;
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const importsDb = specifiers.some((s) => DB_MODULES.some((re) => re.test(s)));
  return {
    inScope: importsDb || usesDbIdentifier || usesComputedLoad,
    hasGuardCall,
    relativeImports: specifiers.filter((s) => s.startsWith(".")),
  };
}

function listFiles(dir: string, recurse: boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (name === "node_modules" || name === ".next" || name === "dist") continue;
    if (statSync(full).isDirectory()) {
      if (recurse) out.push(...listFiles(full, recurse));
    } else if (
      /\.(m|c)?(js|ts)$/.test(name) &&
      !/\.(spec|test|self-test)\.[mc]?[jt]s$/.test(name) &&
      !name.endsWith(".d.ts") &&
      !name.endsWith(".d.cts")
    ) {
      out.push(full);
    }
  }
  return out;
}

function resolveRelative(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const cand of [base, ...[".js", ".cjs", ".mjs", ".ts"].map((e) => base + e)]) {
    try {
      if (statSync(cand).isFile()) return cand;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

const rel = (abs: string) => path.relative(REPO_ROOT, abs).split(path.sep).join("/");

function scan() {
  const files = [
    ...listFiles(path.join(API_DIR, "scripts"), true),
    ...listFiles(path.join(REPO_ROOT, "scripts"), true),
    ...listFiles(path.join(API_DIR, "prisma"), false),
  ];
  // Read as UTF-8 text: one script carries a control character.
  const info = new Map<string, Analysis>(
    files.map((f) => [f, analyze(f, readFileSync(f, "utf8"))]),
  );
  // Fixed point: a file that imports an in-scope file is in scope.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [f, a] of info) {
      if (a.inScope) continue;
      for (const spec of a.relativeImports) {
        const target = resolveRelative(f, spec);
        if (target && info.get(target)?.inScope) {
          a.inScope = true;
          changed = true;
          break;
        }
      }
    }
  }
  return info;
}

describe("analyze() — the pin's own fixtures", () => {
  it("an unguarded DB writer is in scope without a guard call (fails the pin)", () => {
    const a = analyze(
      "fixture.mjs",
      `import pg from "pg";\nconst c = new pg.Client();\nawait c.query("UPDATE \\"Order\\" SET x = 1");`,
    );
    expect(a).toMatchObject({ inScope: true, hasGuardCall: false });
  });

  it("a guard name only in a comment or a string does not count", () => {
    const a = analyze(
      "fixture.mjs",
      `import pg from "pg";\n// assertWritableTenant(tenant, sub, slugs)\n/* filterWritableTenants(rows) */\nconst s = "assertWritableTenant(x)";`,
    );
    expect(a).toMatchObject({ inScope: true, hasGuardCall: false });
  });

  it("a real call counts, bare or through a property", () => {
    expect(
      analyze(
        "a.cjs",
        `const { PrismaClient } = require("@prisma/client");\nassertWritableTenant(t, s, z);`,
      ),
    ).toMatchObject({ inScope: true, hasGuardCall: true });
    expect(
      analyze("b.mjs", `import pg from "pg";\nguard.filterWritableTenants(rows, subs, slugs);`),
    ).toMatchObject({ inScope: true, hasGuardCall: true });
  });

  it("a file with no DB client is out of scope; a PrismaClient identifier alone is in scope", () => {
    expect(analyze("c.mjs", `console.log("hi");`).inScope).toBe(false);
    expect(analyze("d.ts", `const p = new PrismaClient();`).inScope).toBe(true);
  });

  it("a computed require path cannot hide a DB client: it is in scope", () => {
    expect(
      analyze("f.js", `const pg = require(path.join(root, "node_modules", "pg"));`),
    ).toMatchObject({ inScope: true, hasGuardCall: false });
    expect(analyze("g.js", `const x = require("path");`).inScope).toBe(false);
  });

  it('createRequire(...)("pg"), an aliased req("pg") and export-from are loads', () => {
    const direct = analyze(
      "i.mjs",
      `import { createRequire } from "module";\nconst { Client } = createRequire(import.meta.url)("pg");`,
    );
    expect(direct).toMatchObject({ inScope: true, hasGuardCall: false });
    const aliased = analyze(
      "j.mjs",
      `import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nconst { Client } = req("pg");`,
    );
    expect(aliased).toMatchObject({ inScope: true, hasGuardCall: false });
    expect(analyze("k.mjs", `export { Client } from "pg";`).inScope).toBe(true);
    expect(analyze("l.mjs", `export * from "@prisma/client";`).inScope).toBe(true);
    // a relative load through the alias joins the transitive scope
    expect(
      analyze("m.mjs", `const r = createRequire(import.meta.url);\nr("./lib/x.cjs");`)
        .relativeImports,
    ).toEqual(["./lib/x.cjs"]);
    // an alias that loads a non-DB module stays out of scope; an unrelated callee is not a load
    expect(
      analyze("n.mjs", `const req = createRequire(import.meta.url);\nreq("node:path");`).inScope,
    ).toBe(false);
    expect(analyze("o.mjs", `foo("pg");`).inScope).toBe(false);
    // a computed path through the alias cannot hide a client
    expect(
      analyze("p.mjs", `const req = createRequire(import.meta.url);\nreq(name);`).inScope,
    ).toBe(true);
  });

  it("the tunnel-proof destructive-script refusal counts as a real guard call", () => {
    expect(
      analyze(
        "h.js",
        `const pg = require("pg");\nawait assertNoLiveProtectedTenants(prisma, slugs);`,
      ),
    ).toMatchObject({ inScope: true, hasGuardCall: true });
  });

  it("a relative import is recorded for the transitive scope", () => {
    expect(analyze("e.mjs", `import { x } from "./lib/x.mjs";`).relativeImports).toEqual([
      "./lib/x.mjs",
    ]);
  });
});

describe("row 195 — every DB-writing script is guarded or exempt", () => {
  const info = scan();

  it("scans a real population (vacuity guard)", () => {
    const inScope = [...info.values()].filter((a) => a.inScope).length;
    expect(info.size).toBeGreaterThan(100);
    expect(inScope).toBeGreaterThan(50);
  });

  it("every in-scope file has a real guard call or is exempt", () => {
    const offenders = [...info]
      .filter(([f, a]) => a.inScope && !a.hasGuardCall && !(rel(f) in EXEMPT))
      .map(([f]) => rel(f))
      .sort();
    expect(offenders).toEqual([]);
  });

  it("the exempt list has no stale entries and no needless ones", () => {
    const byRel = new Map([...info].map(([f, a]) => [rel(f), a]));
    const stale = Object.keys(EXEMPT).filter((p) => !byRel.has(p));
    const needless = Object.keys(EXEMPT).filter((p) => {
      const a = byRel.get(p);
      return a && (!a.inScope || a.hasGuardCall) && EXEMPT[p] !== "guard-lib";
    });
    expect({ stale, needless }).toEqual({ stale: [], needless: [] });
  });

  it("every exempt reason is one of the known keywords", () => {
    for (const reason of Object.values(EXEMPT)) expect(EXEMPT_REASONS).toContain(reason);
  });
});
