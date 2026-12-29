/**
 * T2 (R2) — static guard: no scheduled job in `apps/api/src` may use a bare `@Cron(`.
 *
 * Every tick must go through `@LeaderCron(expr, "<area>.<method>")` so exactly one replica runs
 * it (`apps/api/src/common/cron-lock.ts`). This walks the tree instead of asserting per file, so
 * a NEW bare `@Cron(` added anywhere fails here rather than duplicating silently in production.
 *
 * Excluded: `*.spec.ts` (they contain both literals as data) and `common/cron-lock.ts` (it is the
 * only legitimate `Cron` call site).
 */

import * as fs from "fs";
import * as path from "path";

const SRC_ROOT = path.resolve(__dirname, "..");
const CRON_LOCK = path.join(SRC_ROOT, "common", "cron-lock.ts");

/** Every `@LeaderCron` job name, exactly as spec R2 lists them. */
const EXPECTED_NAMES = [
  "authorization-expiry.runExpirySweep",
  "billing-cron.expireTrials",
  "billing-cron.expireGrace",
  "billing-cron.applyScheduledDowngrades",
  "billing-cron.pushUpcomingDowngradePrices",
  "billing-cron.applyScheduledCancellations",
  "billing-cron.rollCycles",
  "billing-cron.warnTrialsEnding",
  "billing-invoice.issueDue",
  "billing-invoice.remind",
  "billing.reconcileCanceledSubscriptions",
  "billing.reconcileFinishedCheckouts",
  "billing.reconcileParkedCheckouts",
  "billing.endCardBilling",
  "billing.firstChargeNotice",
  "billing.catchupSweep",
  "billing.dunningSweep",
  "billing.dunningDiscovery",
  "billing.pauseReconcile",
  "billing.pauseReconcileFirst",
  "billing.paymentDueNotice",
  "order-templates.generateDailyOrders",
  "orders.cronSweepPendingOrders",
  "recurring-invoices.generateDueRecurringInvoices",
  "regulated-filing.autoPrepareClosedFilings",
  "commission-reconciliation.reconcileCommissions",
  "tobacco-report.generateMonthlyReports",
  "crm-gohighlevel.poll",
  "platform-admin.mirrorSync",
  "inventory.sendLowStockDigest",
  "billing.reviewExpiredOverrides",
  "billing.warnBillablePilotsEnding",
  "billing.addonInvariants",
  "billing.revokeExpiredOverrides",
  "invoices.markOverdue",
  "invoices.reportOutOfStep",
  "invoices.dueAlerts",
  "onboarding.refreshAutoChecks",
  "onboarding.sendReminders",
  "onboarding.purgeIntakeFiles",
  "mailbox-alert.sweepPending",
  "email.pruneDeliveries",
  "counter.parkSweep",
  "drivers.pruneLocations",
].sort();

function collectSourceFiles(dir: string, out: string[] = [], includeSpecs = false): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      collectSourceFiles(full, out, includeSpecs);
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;
    if (!includeSpecs && entry.name.endsWith(".spec.ts")) continue;
    if (full === CRON_LOCK) continue;
    out.push(full);
  }
  return out;
}

const FILES = collectSourceFiles(SRC_ROOT);
// The IMPORT guard below is deliberately wider than the decorator guard: it keeps spec files in,
// because a spec that imports `Cron` can register a real, un-elected job inside a testing module.
const FILES_WITH_SPECS = collectSourceFiles(SRC_ROOT, [], true);
// `@LeaderCron(` does NOT contain `@Cron(` — the character before `Cron(` is `r` — so this
// pattern counts bare decorators only.
const BARE_CRON = /@Cron\(/g;
const LEADER_CRON = /@LeaderCron\(/g;
// Multi-line tolerant: prettier wraps a long site across lines and adds a trailing comma
// (`recurring-invoices.generateDueRecurringInvoices`), so whitespace spans and the `,?` matter.
const LEADER_CRON_SITE =
  /@LeaderCron\(\s*(?:"[^"]*"|CronExpression\.[A-Z_]+)\s*,\s*"([^"]+)"\s*(?:,\s*\{ timeZone: "UTC" \}\s*)?,?\s*\)/g;

function countMatches(text: string, re: RegExp): number {
  return text.match(new RegExp(re.source, "g"))?.length ?? 0;
}

// Named-import list of any `@nestjs/schedule` import, e.g. `import { Cron, type CronOptions } from
// "@nestjs/schedule"`. `[^}]*` spans newlines, so a prettier-wrapped list is captured whole.
const SCHEDULE_IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']@nestjs\/schedule["']/;

/** Every identifier named-imported from `@nestjs/schedule`, `type` and `as` aliases resolved. */
function scheduleImportSpecifiers(text: string): string[] {
  const names: string[] = [];
  const re = new RegExp(SCHEDULE_IMPORT.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    for (const raw of m[1].split(",")) {
      // `type Cron` and `Cron as X` both still bring `Cron` in — the IMPORTED name is what
      // matters, not the local binding, so take the first identifier of each specifier.
      const name = raw
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        .trim();
      if (name) names.push(name);
    }
  }
  return names;
}

describe("no bare @Cron in apps/api/src (T2, R2)", () => {
  const sources = FILES.map((file) => ({
    file: path.relative(SRC_ROOT, file).replace(/\\/g, "/"),
    text: fs.readFileSync(file, "utf8"),
  }));

  it("walks a non-trivial number of source files (guards against an empty scan reporting green)", () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it("has zero bare `@Cron(` decorators", () => {
    const offenders = sources
      .filter((s) => countMatches(s.text, BARE_CRON) > 0)
      .map((s) => `${s.file} (${countMatches(s.text, BARE_CRON)})`);

    expect(offenders).toEqual([]);
  });

  it("has exactly 44 `@LeaderCron(` sites, every one of them well-formed", () => {
    const declared = sources.reduce((n, s) => n + countMatches(s.text, LEADER_CRON), 0);
    const wellFormed = sources.reduce((n, s) => n + countMatches(s.text, LEADER_CRON_SITE), 0);

    // N3 (billing-cron.warnTrialsEnding) and N4 (inventory.sendLowStockDigest) each
    // independently bumped 15 -> 16; merged together the true count was 17. Feature grants v2
    // brief B (2026-09-17) added billing.reviewExpiredOverrides, bumping 17 -> 18; B569 added billing.revokeExpiredOverrides, 18 -> 19.
    // #2520 (SA-495a) scheduled invoices.markOverdue per tenant zone, 19 -> 20.
    // #2159 S1 added onboarding.refreshAutoChecks, 20 -> 21.
    // #2159 S5 added onboarding.sendReminders + onboarding.purgeIntakeFiles, 21 -> 23.
    // #2113 (SA-528) added mailbox-alert.sweepPending, 23 -> 24.
    // WS4 (SA-606) added email.pruneDeliveries (90-day EmailDelivery retention), 24 -> 25.
    // Manual invoices due PR1 added billing-invoice.issueDue (dark: RF_INVOICING_MODE=off), 25 -> 26.
    // Manual invoices due PR3 added billing-invoice.remind (d0/d7/d14 reminders, live mode only), 26 -> 27.
    // B1158 added billing.reconcileParkedCheckouts (parked ACH/SEPA checkouts), 27 -> 28.
    // R1 option B added billing-cron.pushUpcomingDowngradePrices (the pre-renewal downgrade price push), 28 -> 29.
    // SA-748 added counter.parkSweep (hourly parked-cart cleanup), 29 -> 30.
    // SA-733r3 N2 added billing.catchupSweep (the October catch-up claim sweep), 30 -> 31.
    // SA-733r7 PR-B3 added billing.dunningSweep, billing.pauseReconcile, billing.pauseReconcileFirst and the daily
    // billing.dunningDiscovery (SA-733r M2), 31 -> 35.
    // SA-788 (b) added billing.addonInvariants (the daily add-on invariant), 35 -> 36.
    // R25 added billing.warnBillablePilotsEnding (owner email 7 days before a billable free period ends), 36 -> 37.
    // AUTOPAY-1 PR-N1 added billing.paymentDueNotice (hourly admin email: payment due / card needed), 37 -> 38.
    // B1659 PR-D added invoices.reportOutOfStep (daily read-only out-of-step report), 38 -> 39.
    // W-1489 PR-A added invoices.dueAlerts (daily staff digest of invoices coming due or late), 39 -> 40.
    // B184 added drivers.pruneLocations (90-day driver GPS breadcrumb retention), 40 -> 41.
    // W-2917 added billing.reconcileFinishedCheckouts, 41 -> 42.
    // W-2917 added billing.endCardBilling (hourly, ends card payments Stripe did not confirm), 42 -> 43.
    // W-2917 added billing.firstChargeNotice (hourly mails before the first charge of a card added in the trial), 43 -> 44.
    expect(declared).toBe(44);
    // A site that does not match the full `(expr, "name")` shape would be invisible to the name
    // assertions below, so pin the two counts together.
    expect(wellFormed).toBe(declared);
  });

  describe("the `Cron` identifier is imported in exactly one place", () => {
    // Stronger than the decorator scan: a bare `@Cron(` is the visible symptom, but the IMPORT is
    // the capability. A file that pulls `Cron` in can also apply it indirectly (aliased, or via
    // `applyDecorators`), which `BARE_CRON` would never see. `CronExpression` and `ScheduleModule`
    // are ordinary imports and stay allowed.
    const specImports = FILES_WITH_SPECS.map((file) => ({
      file: path.relative(SRC_ROOT, file).replace(/\\/g, "/"),
      names: scheduleImportSpecifiers(fs.readFileSync(file, "utf8")),
    }));

    it("parses named imports from @nestjs/schedule at all (a regex matching nothing would report green)", () => {
      // The two identifiers the app legitimately imports today — if neither is found, the parser
      // is broken and the offender assertion below is meaningless.
      const all = new Set(specImports.flatMap((s) => s.names));
      expect(all.has("CronExpression")).toBe(true);
      expect(all.has("ScheduleModule")).toBe(true);
      // And it must genuinely see `Cron` where it IS imported: `common/cron-lock.ts`, the one file
      // excluded from this scan.
      expect(scheduleImportSpecifiers(fs.readFileSync(CRON_LOCK, "utf8"))).toContain("Cron");
    });

    it("has no file other than common/cron-lock.ts importing `Cron` from @nestjs/schedule", () => {
      const offenders = specImports.filter((s) => s.names.includes("Cron")).map((s) => s.file);

      expect(offenders).toEqual([]);
    });
  });

  it("registers the 37 expected job names, all unique", () => {
    const names: string[] = [];
    for (const s of sources) {
      const re = new RegExp(LEADER_CRON_SITE.source, "g");
      let m: RegExpExecArray | null;
      while ((m = re.exec(s.text)) !== null) names.push(m[1]);
    }

    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual(EXPECTED_NAMES);
  });
});
