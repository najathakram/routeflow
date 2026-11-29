/**
 * SA-1304 Y2 (W-1433), SA-B ruling 7252263294: the structural pin for `NO_SNAPSHOT_BEFORE_Y4A`.
 *
 * The constant is `null`: every subscription row is MONTHLY by construction until Y4a adds `annualPriceSnapshot`, so the
 * narrow selects that feed `priceSubscription` pass it. It is referenced ONLY at the sites below (and in specs). A new
 * caller fails here, because a bare constant at a site that can see a yearly row would count that row as monthly in MRR.
 * Y4a deletes the constant, then tsc fails at each site below until it reads the real column; it also deletes this pin.
 *
 * Counted: non-spec source lines that use the name, excluding comment lines and `import` lines.
 */
import * as fs from "fs";
import * as path from "path";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const NAME = /\bNO_SNAPSHOT_BEFORE_Y4A\b/;
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { GENERATED_DIRS } = require("../../../../scripts/lib/generated-dirs.cjs") as {
  GENERATED_DIRS: readonly string[];
};
const SKIP_DIRS = new Set([...GENERATED_DIRS, "__tests__", "e2e", ".git", "local-assets"]);
const SCAN_ROOTS = ["apps", "packages", "scripts"];

/** repo-relative path -> exact number of code lines that use the constant. */
const ALLOWED: Record<string, { count: number; why: string }> = {
  "packages/pricing/src/subscription-term.ts": { count: 1, why: "the declaration" },
  "apps/api/src/billing/mrr.service.ts": {
    count: 3,
    why: "computeOverview rows, payingPriceClasses rows, priceTenant's select (the narrow selects tsc found)",
  },
  "apps/api/src/billing/billing-cron.service.ts": {
    count: 1,
    why: "applyScheduledCancellations: the churn contribution booked when a cancelled subscription locks (SA-B 7252707670 point 1)",
  },
  "apps/api/src/platform-admin/platform-admin.service.ts": {
    count: 2,
    why: "updateStatus' crossing contribution and the manual-activation crossing's base contribution",
  },
};

/** Code lines (not comments, not imports) of `source` that use the constant. */
export function countUses(source: string): number {
  return source.split("\n").filter((line) => {
    const t = line.trim();
    if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return false;
    if (t.startsWith("import ")) return false;
    return NAME.test(line.replace(/\/\/.*$/, ""));
  }).length;
}

function collect(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full, out);
    else if (
      /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name) &&
      !/\.(spec|test)\.[tj]sx?$/.test(entry.name)
    )
      out.push(full);
  }
}

describe("NO_SNAPSHOT_BEFORE_Y4A is used only at the listed sites (SA-1304 Y2)", () => {
  it("the detector counts a use, and ignores a comment, an import and a longer name", () => {
    expect(countUses("annualPriceSnapshot: NO_SNAPSHOT_BEFORE_Y4A,")).toBe(1);
    expect(countUses("export const NO_SNAPSHOT_BEFORE_Y4A = null;")).toBe(1);
    expect(countUses("// pass NO_SNAPSHOT_BEFORE_Y4A here")).toBe(0);
    expect(countUses(" * NO_SNAPSHOT_BEFORE_Y4A is null")).toBe(0);
    expect(countUses('import { NO_SNAPSHOT_BEFORE_Y4A } from "@routeflow/pricing";')).toBe(0);
    expect(countUses("const x = NO_SNAPSHOT_BEFORE_Y4A_TWO;")).toBe(0);
  });

  const found = new Map<string, number>();
  const files: string[] = [];
  for (const root of SCAN_ROOTS) collect(path.join(REPO_ROOT, root), files);
  for (const f of files) {
    const n = countUses(fs.readFileSync(f, "utf8"));
    if (n > 0) found.set(path.relative(REPO_ROOT, f).split(path.sep).join("/"), n);
  }

  it("no other non-spec file uses it, and no listed file uses it more than its count", () => {
    const over = [...found.entries()]
      .filter(([file, n]) => n > (ALLOWED[file]?.count ?? 0))
      .map(([file, n]) => `${file}: ${n} (allowed ${ALLOWED[file]?.count ?? 0})`);
    expect(over).toEqual([]);
  });

  it("a listed site that no longer uses it is removed from the list (shrink-only)", () => {
    const stale = Object.entries(ALLOWED)
      .filter(([file, { count }]) => (found.get(file) ?? 0) < count)
      .map(([file]) => file);
    expect(stale).toEqual([]);
  });
});
