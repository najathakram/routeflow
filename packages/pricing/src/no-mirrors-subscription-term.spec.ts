/**
 * SA-1304 Y2 (W-1433) — no-mirrors pin for the subscription term money. The yearly price rule, the add-on price per
 * term, term proration, `periodMonths`, `termDaysBetween`, `yearSaving` and the run-rate helpers live ONCE, in
 * `packages/pricing/src/subscription-term.ts`; the api, the web admin and mobile import them. A local definition of
 * any of them in non-spec app source fails this spec. A re-export (`export { annualFromMonthly } from "@routeflow/pricing"`)
 * is not a definition and passes: `billing-math.ts` and `plan-price.ts` keep their old import paths that way.
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative, sep } from "path";

const REPO_ROOT = join(__dirname, "..", "..", "..");
const ROOTS = ["apps/api/src", "apps/web", "apps/mobile"];
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { GENERATED_DIRS } = require("../../../scripts/lib/generated-dirs.cjs") as {
  GENERATED_DIRS: readonly string[];
};
const SKIP_DIRS = new Set([...GENERATED_DIRS, "__tests__", "e2e"]);
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.(spec|test)\.[tj]sx?$/;

const NAMES = [
  "annualFromMonthly",
  "addonCyclePrice",
  "prorateTerm",
  "prorateDays",
  "prorateDaily",
  "periodMonths",
  "termDaysBetween",
  "yearSaving",
  "isRunRateYearly",
  "monthlyRunRate",
  "runRateDelta",
];
const DEFINITION = new RegExp(`\\b(?:const|let|var|function)\\s+(?:${NAMES.join("|")})\\b`);

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (EXT.test(name) && !TEST_FILE.test(name)) out.push(full);
  }
}

describe("T17 subscription-term no-mirrors (SA-1304 Y2): the term and run-rate helpers live only in the pricing home", () => {
  it("the detector sees a local definition, and ignores a re-export or a call", () => {
    expect(DEFINITION.test("export function annualFromMonthly(monthly: number) {")).toBe(true);
    expect(DEFINITION.test("const prorateDaily = (m: number) => m;")).toBe(true);
    expect(DEFINITION.test("export function termDaysBetween(from: Date, to: Date) {")).toBe(true);
    expect(
      DEFINITION.test("export { annualFromMonthly, prorateDaily } from '@routeflow/pricing';"),
    ).toBe(false);
    expect(DEFINITION.test("const a = annualFromMonthly(monthly);")).toBe(false);
  });

  it("no app source defines a term figure itself", () => {
    const files: string[] = [];
    for (const root of ROOTS) walk(join(REPO_ROOT, root), files);
    const hits: string[] = [];
    for (const file of files) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (DEFINITION.test(line)) {
            hits.push(`${relative(REPO_ROOT, file).split(sep).join("/")}:${i + 1}: ${line.trim()}`);
          }
        });
    }
    expect(hits).toEqual([]);
  });
});
