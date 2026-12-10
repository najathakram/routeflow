/**
 * W-1473 C3 (R-1312 carry): ONE in-memory test of "is this advance reversed", `isReversedAdvance`, next to the writer
 * that stamps it. The bounce reads it instead of its own `endsWith`, and its freeze note is dated by the request's
 * `ctx.now`, never a fresh clock.
 */
import * as fs from "fs";
import * as path from "path";
import { isReversedAdvance } from "./advance-balance-write";

describe("isReversedAdvance", () => {
  it.each([
    [null, false],
    [undefined, false],
    ["", false],
    ["CHK 1001", false],
    ["REVERSED", false],
    ["CHK 1001:REVERSED", true],
    [":REVERSED", true],
    ["RUN:r1:STOP:s1:REVERSED", true],
  ])("%j -> %s", (reference, expected) => {
    expect(isReversedAdvance({ reference })).toBe(expected);
  });

  it("the kept-credit undo reads it and dates its note by ctx.now", () => {
    const src = fs.readFileSync(path.join(__dirname, "../invoices/kept-credit-undo.ts"), "utf8");
    expect(src).toMatch(/\bisReversedAdvance\(/);
    expect(src).not.toMatch(/endsWith\(\s*REVERSED_SUFFIX/);
    expect(src).toMatch(/REVERSED \$\{ctx\.now\.toISOString\(\)\}: \$\{ctx\.note\}/);
    expect(src).not.toMatch(/new Date\(\)/);
  });
});
