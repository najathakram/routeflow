/**
 * IF-3c PR 23b: every non-spec file that reads Invoice money declares include, exclude or N/A for an opening-balance
 * invoice. An undeclared reader fails the build; a census that read nothing fails too (no vacuous pass).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { censusProblems, scanReaders } from "./invoice-reader-census";
import { READER_DECLARATIONS } from "./invoice-reader-census.declarations";

const SRC = join(__dirname, "..");

describe("IF-3c invoice reader census", () => {
  it("every reader of Invoice money is declared, and every declaration holds", () => {
    expect(censusProblems(scanReaders(SRC), READER_DECLARATIONS)).toEqual([]);
  });

  it("the real scan is not vacuous", () => {
    const scan = scanReaders(SRC);
    expect(scan.scanned).toBeGreaterThan(500);
    expect(scan.readers.length).toBeGreaterThan(40);
  });

  describe("the census itself (fixtures)", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "census-"));
      mkdirSync(join(dir, "x"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const fake = `export const f = (db) => db.invoice.aggregate({ _sum: { total: true } });\n`;

    it("fails when a new non-spec file aggregates Invoice without declaring", () => {
      writeFileSync(join(dir, "x", "fake-reader.ts"), fake);
      const problems = censusProblems(scanReaders(dir), {});
      expect(problems).toEqual([expect.stringContaining("x/fake-reader.ts: reads Invoice money")]);
    });

    it("passes once the fake declares itself, and fails if X is declared without the predicate", () => {
      writeFileSync(join(dir, "x", "fake-reader.ts"), fake);
      const scan = scanReaders(dir);
      expect(censusProblems(scan, { "x/fake-reader.ts": { v: "I", why: "test" } })).toEqual([]);
      expect(censusProblems(scan, { "x/fake-reader.ts": { v: "X", why: "test" } })).toEqual([
        expect.stringContaining(
          "declared X but this read does not spread EXCLUDE_OPENING_INVOICES inside its own call",
        ),
      ]);
    });

    it("fails a new unguarded read in an X file that already imports the predicate", () => {
      writeFileSync(
        join(dir, "x", "fake-reader.ts"),
        `import { EXCLUDE_OPENING_INVOICES } from "../common/invoiced-sales";
` +
          `export const ok = (db) => db.invoice.aggregate({ where: { ...EXCLUDE_OPENING_INVOICES }, _sum: { total: true } });
` +
          `export const bad = (db) => db.invoice.findMany({ where: { status: "SENT" }, select: { total: true } });
`,
      );
      const problems = censusProblems(scanReaders(dir), {
        "x/fake-reader.ts": { v: "X", why: "test" },
      });
      expect(problems).toEqual([expect.stringContaining("x/fake-reader.ts:3: declared X")]);
      expect(problems[0]).toContain("invoice-reader-census.declarations.ts");
    });

    it("fails a per-site file whose call site has no marker", () => {
      writeFileSync(join(dir, "x", "fake-reader.ts"), fake);
      expect(
        censusProblems(scanReaders(dir), { "x/fake-reader.ts": { v: "per-site", why: "mixed" } }),
      ).toEqual([expect.stringContaining("has no")]);
    });

    it("fails when it reads zero files", () => {
      expect(censusProblems(scanReaders(dir), {})).toEqual([
        expect.stringContaining("vacuous pass"),
      ]);
    });

    it("fails a stale declaration for a file that no longer reads Invoice", () => {
      writeFileSync(join(dir, "x", "fake-reader.ts"), fake);
      const decl = {
        "x/fake-reader.ts": { v: "I" as const, why: "t" },
        "x/gone.ts": { v: "I" as const, why: "t" },
      };
      expect(censusProblems(scanReaders(dir), decl)).toEqual([
        expect.stringContaining("x/gone.ts: declared but no longer a reader"),
      ]);
    });
  });
});
