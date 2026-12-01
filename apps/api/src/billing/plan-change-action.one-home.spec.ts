import * as fs from "fs";
import * as path from "path";

/**
 * AUTOPAY-1 PR-1 (test 1.4): `PlanChangeAction`, the route the quote names (SUBSCRIBE, UPGRADE, ..., CHECKOUT), has ONE
 * home, packages/types/api/billing.ts (`@routeflow/types`), so the API that names the route and the web that follows it
 * can never disagree on a value. A re-export (`export type { PlanChangeAction }`) is not a declaration.
 */
const ROOT = path.resolve(__dirname, "../../../..");
const SCAN = ["apps/api/src", "apps/web", "apps/mobile", "packages"];
const SKIP = new Set(["node_modules", ".next", "dist", ".expo", "coverage", ".turbo"]);
const HOME = "packages/types/api/billing.ts";

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.[cm]?[tj]sx?$/.test(e.name) && !/\.(spec|test)\.[tj]sx?$/.test(e.name)) out.push(p);
  }
}

describe("AUTOPAY-1 PR-1: PlanChangeAction is declared once", () => {
  const files: string[] = [];
  for (const r of SCAN) walk(path.join(ROOT, r), files);
  // a declaration (`type X =`, `interface X {`, `enum X {`), never an import or re-export (`type X,` / `type { X }`)
  const DECL = /\b(?:type|enum|interface)\s+PlanChangeAction\b\s*(?:=|<|\{)/;
  const declaring = files
    .filter((f) => DECL.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(ROOT, f).split(path.sep).join("/"));

  it("1.4 PlanChangeAction is declared once, in @routeflow/types, and includes CHECKOUT", () => {
    expect(declaring).toEqual([HOME]);
    const home = fs.readFileSync(path.join(ROOT, HOME), "utf8");
    const decl = home.slice(home.search(DECL)).split(";")[0];
    expect(decl).toContain('"CHECKOUT"');
  });

  it("the scan reads the trees it claims (not a vacuous pass)", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.map((f) => path.relative(ROOT, f).split(path.sep).join("/"))).toContain(HOME);
  });
});
