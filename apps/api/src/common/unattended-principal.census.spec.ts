/**
 * IF-1S.R PR 3, T13 (decision 2026-12-07, rule 3): the unattended principal is the ONE place a JwtPayload is built with a
 * `sub` that is truly null (a documented cast in `common/unattended-principal.ts`). It is a way to act as nobody, so it must
 * not spread: only `recurring-invoices/recurring-sale.ts` may import it. No other module, no controller, no other service.
 *
 * The pin has three parts, each able to go red:
 *  1. the principal's own file exists (master: it does not);
 *  2. the importers of that file, as a sorted list of repo paths under src, equal exactly [recurring-sale.ts] (master: []);
 *  3. the scan itself works (L-377): it read files, and a probe that adds a second importer to the same scan makes it name it.
 *
 * Specs and test helpers are not importers: a spec may import the principal to assert on its shape.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const SRC = join(__dirname, "..");
const PRINCIPAL = "common/unattended-principal.ts";
const ALLOWED_IMPORTERS = ["recurring-invoices/recurring-sale.ts"];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (
      /\.ts$/.test(name) &&
      !/\.(spec|test)\.ts$/.test(name) &&
      !/\/testing\//.test(p.replace(/\\/g, "/"))
    )
      out.push(p);
  }
  return out;
}

/** Any import or require whose module path ends in `unattended-principal` (a relative path, an alias or a re-export). */
const IMPORTS_PRINCIPAL =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*unattended-principal(?:\.[jt]s)?["']/;

/** The repo paths (under src) of the files in `files` that import the principal, sorted. `read` is injectable for the probe. */
function importersOf(files: string[], read: (f: string) => string): string[] {
  return files
    .filter((f) => relative(SRC, f).replace(/\\/g, "/") !== PRINCIPAL)
    .filter((f) => IMPORTS_PRINCIPAL.test(read(f)))
    .map((f) => relative(SRC, f).replace(/\\/g, "/"))
    .sort();
}

describe("IF-1S.R PR 3 T13: only recurring-sale.ts imports the unattended principal", () => {
  const files = sourceFiles(SRC);

  it("the principal's own file exists (master: absent)", () => {
    expect(existsSync(join(SRC, PRINCIPAL))).toBe(true);
  });

  it("the importers of the principal are exactly recurring-sale.ts (master: none)", () => {
    expect(files.length).toBeGreaterThan(500); // the scan read the tree (L-377): a scan of zero files proves nothing
    expect(importersOf(files, (f) => readFileSync(f, "utf8"))).toEqual(ALLOWED_IMPORTERS);
  });

  it("probe: a second importer in the scan is named (the pin can go red)", () => {
    const rogue = join(SRC, "orders", "rogue-caller.ts");
    const probed = importersOf([...files, rogue], (f) =>
      f === rogue
        ? `import { unattendedPrincipal } from "../common/unattended-principal";`
        : readFileSync(f, "utf8"),
    );
    expect(probed).toContain("orders/rogue-caller.ts");
  });

  it("probe: the import pattern reads the shapes the repo writes", () => {
    for (const line of [
      `import { x } from "../common/unattended-principal";`,
      `import { x } from '../common/unattended-principal'`,
      `const m = await import("../common/unattended-principal");`,
      `const m = require("./unattended-principal");`,
      `export { x } from "../common/unattended-principal";`,
    ])
      expect(IMPORTS_PRINCIPAL.test(line)).toBe(true);
    expect(IMPORTS_PRINCIPAL.test(`import { x } from "../common/other-principal";`)).toBe(false);
  });
});
