import * as fs from "fs";
import * as path from "path";

/**
 * W-1497 PR-A (structural, L-202): the saved-layout table has ONE door, surface-layout-store.ts. No other source file
 * (specs excepted) names the `surfaceLayout` delegate or the "SurfaceLayout" table, so a second writer cannot appear
 * without this spec going red. A later reader or deleter (W-1499 T8b, T3c) goes through the store too.
 */
const SRC = path.resolve(__dirname, "..");
const STORE = path.join(__dirname, "surface-layout-store.ts");

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) && !e.name.endsWith(".d.ts")
      ? [p]
      : [];
  });
}

// The delegate, or the table in raw SQL (the audit entity type is also spelled SurfaceLayout, as a plain string).
const TOUCHES =
  /\bsurfaceLayout\b|\b(?:FROM|INTO|UPDATE|JOIN|from|into|update|join)\s+"SurfaceLayout"/;

describe("only the store writes SurfaceLayout (W-1497 PR-A)", () => {
  const files = sources(SRC);

  it("scans a real source tree and the store exists with its writes (a scan that finds nothing must fail)", () => {
    expect(files.length).toBeGreaterThan(300);
    expect(fs.existsSync(STORE)).toBe(true);
    const store = fs.readFileSync(STORE, "utf8");
    expect(store).toMatch(/surfaceLayout\s*\.\s*createMany\b/);
    expect(store).toMatch(/surfaceLayout\s*\.\s*updateMany\b/);
  });

  it("no other non-spec source file touches the surfaceLayout delegate or the SurfaceLayout table", () => {
    const offenders = files
      .filter((f) => f !== STORE)
      .filter((f) => TOUCHES.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"));
    expect(offenders).toEqual([]);
  });

  it("the store itself never deletes: a reset keeps the row (A2)", () => {
    const store = fs.existsSync(STORE) ? fs.readFileSync(STORE, "utf8") : "";
    expect(store).not.toMatch(/surfaceLayout\s*\.\s*(delete|deleteMany)\b/);
  });
});
