/**
 * IF-5a (invoice-first decision, section 4 attack 3): one balance basis. Every non-spec file that reads the open-balance
 * basis (imports `OPEN_BALANCE_INVOICE_WHERE` or `statementOutstandingAmount`, or takes `open-balance-basis` whole) is
 * listed here. A new reader fails this census until it is added on purpose, and the PR that adds it also adds its case
 * to `balance-basis-parity.db.spec.ts` (a merge condition), so no surface can show a second figure.
 */
import * as fs from "fs";
import * as path from "path";

const SRC = path.resolve(__dirname, "..");

/** The readers on master at IF-5a (paths relative to apps/api/src). */
const READERS = [
  "customers/account-statement.ts",
  "customers/customer-statement.ts",
  "customers/invoice-account-balance.ts",
  "customers/open-balances.ts",
];

const NAMED =
  /\bimport\s+(?:type\s+)?\{[^}]*\b(?:OPEN_BALANCE_INVOICE_WHERE|statementOutstandingAmount)\b[^}]*\}\s*from\s*["'][^"']+["']/;
const WHOLE = /(?:import\s+\*\s+as\s+\w+\s+from|require\()\s*["'][^"']*open-balance-basis["']/;

const readsBasis = (source: string): boolean => NAMED.test(source) || WHOLE.test(source);

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sourceFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) ? [p] : [];
  });
}

describe("open-balance basis readers (IF-5a census)", () => {
  it("every reader of the open-balance basis is listed", () => {
    const found = sourceFiles(SRC)
      .filter((f) => readsBasis(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .sort();
    expect(found).toEqual(READERS);
  });

  it("the matcher sees a multi-line named import, a type import and a whole-module import, and not a comment", () => {
    expect(
      readsBasis('import {\n  a,\n  statementOutstandingAmount,\n} from "./customer-statement";'),
    ).toBe(true);
    expect(
      readsBasis('import type { OPEN_BALANCE_INVOICE_WHERE } from "./open-balance-basis";'),
    ).toBe(true);
    expect(readsBasis('import * as basis from "../customers/open-balance-basis";')).toBe(true);
    expect(readsBasis("// see OPEN_BALANCE_INVOICE_WHERE in open-balance-basis.ts")).toBe(false);
  });
});
