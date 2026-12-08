/**
 * IF-1S.R PR 3, G5 (decision 2026-12-07, rule 5 and the PR 3 brief): the recurring run is a NEW caller of `create()`'s
 * internal `options.sourceLines` (orders/source-line.ts), the way `approveNextDelivery` (C8) is. A second caller that
 * carries a line's price and pack must be in the copier registry, with every key of a `SourceLine` classified `viaOptions`,
 * and each key must be written as a literal in the caller's own `sourceLines` object (the checker reads literal keys only;
 * a spread or a helper's return would hide a key it never sees: "a literal with every key the copier contract lists").
 *
 * Kept beside, not inside, copier-contract.spec.ts: that spec is the generic contract; this pin is the one row PR 3 owes it,
 * so it can go red on its own with the named wrong value (master: no row at all).
 *
 * Reads the registry row by FILE (`recurring-invoices/recurring-sale.ts`), never by an id the builder has not picked, and
 * the function from the row, so the builder may name the composer and the row's id as it likes.
 */
import * as fs from "fs";
import * as path from "path";
import { optionsPassedKeys } from "./copier-ast";
import { COPIERS } from "./copier-registry";

const SRC = path.resolve(__dirname, "../../..");
const COMPOSER_FILE = "recurring-invoices/recurring-sale.ts";
/** Every key of `SourceLine` (orders/source-line.ts), typed here on purpose: a key added there must be added here too. */
const SOURCE_LINE_KEYS = [
  "unitsPerBox",
  "unitPrice",
  "priceType",
  "originalPrice",
  "overrideReason",
  "overriddenBy",
];
const words = (s?: string) => (s ?? "").split(/\s+/).filter(Boolean);

describe("IF-1S.R PR 3 G5: the recurring sale's sourceLines caller is a registered copier", () => {
  const rows = COPIERS.filter((c) => c.file === COMPOSER_FILE);

  it("the registry has exactly one row for recurring-sale.ts (master: none)", () => {
    expect(rows.map((r) => r.id)).toHaveLength(1);
  });

  it("the row targets OrderItem and classifies every SourceLine key as viaOptions (master: no row)", () => {
    const [row] = rows;
    expect(row?.target).toBe("OrderItem");
    expect(words(row?.viaOptions).sort()).toEqual([...SOURCE_LINE_KEYS].sort());
  });

  it("the caller writes each of those keys as a literal inside its sourceLines object (master: none)", () => {
    const [row] = rows;
    const src = fs.readFileSync(path.join(SRC, COMPOSER_FILE), "utf8");
    const passed = optionsPassedKeys(src, row?.fn ?? "", "sourceLines");
    expect(passed.size).toBeGreaterThan(0); // the hand-off exists: an empty set means no literal was found
    expect([...SOURCE_LINE_KEYS].filter((k) => !passed.has(k))).toEqual([]);
  });

  it("probe: a sourceLines literal that drops a key is named by the same check", () => {
    const src = `function compose() { return build({ sourceLines: { [id]: { unitsPerBox: 1, unitPrice: 2 } } }); }`;
    const passed = optionsPassedKeys(src, "compose", "sourceLines");
    expect([...SOURCE_LINE_KEYS].filter((k) => !passed.has(k))).toEqual([
      "priceType",
      "originalPrice",
      "overrideReason",
      "overriddenBy",
    ]);
  });
});
