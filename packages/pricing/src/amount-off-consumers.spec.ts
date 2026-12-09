/**
 * W-1764 consumer pin: a typed amount off one selling unit resolves through `resolveAmountOff`
 * (packages/pricing/src/amount-off.ts), the one rule that refuses an amount above the price.
 * No source file in apps/web may clamp `anchor - amount` to 0 by hand.
 * Modelled on component-price-consumers.spec.ts.
 */
import * as fs from "fs";
import * as path from "path";

// apps/mobile is a parked follow-up for W-1764 (no mobile development, owner rule); its clamp in
// PriceOverrideModal.tsx is not an exemption, and ROOTS gains "apps/mobile" when that part lands.
const REPO_ROOT = path.resolve(__dirname, "../../..");
const ROOTS = ["apps/web"];
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { GENERATED_DIRS } = require("../../../scripts/lib/generated-dirs.cjs") as {
  GENERATED_DIRS: readonly string[];
};
const SKIP_DIRS = new Set([...GENERATED_DIRS]);
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const CLAMP = /Math\.max\(\s*0\s*,\s*(basePrice|priceBase|line\.tierPrice|tierPrice)\s*-/;

function walk(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out);
    } else if (EXT.test(e.name)) {
      out.push(path.join(dir, e.name));
    }
  }
}

describe("no amount-off clamp outside @routeflow/pricing", () => {
  const files: string[] = [];
  for (const r of ROOTS) walk(path.join(REPO_ROOT, r), files);

  it("scans a non-empty file set in every root (L-202: never vacuous)", () => {
    for (const r of ROOTS) {
      const n = files.filter((f) => f.startsWith(path.join(REPO_ROOT, r) + path.sep)).length;
      expect({ root: r, scanned: n > 0 }).toEqual({ root: r, scanned: true });
    }
  });

  it("no amount-off clamp outside @routeflow/pricing", () => {
    const offenders = files
      .filter((f) => !f.endsWith(".spec.ts") && CLAMP.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/"));
    expect(offenders).toEqual([]);
  });
});
