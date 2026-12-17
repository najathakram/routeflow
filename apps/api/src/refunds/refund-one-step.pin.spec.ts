/**
 * W-1495 N1 pin: a payout is ONE step. Owner 12-14 Q1: staff pays at once and the admins are told. A production call that
 * passes `selfApprove: false` would leave a REQUESTED row nothing can decide (refund-reader hides it, no decide route).
 * If an approval step is ever wanted, this is the one switch to change on purpose.
 */
import * as fs from "fs";
import * as path from "path";

const SRC_ROOT = path.resolve(__dirname, "..");
const CALL = /\brecordRefund(?:InTx)?\(/g;

/** Every production call of the writer whose argument does not say `selfApprove: true`. */
function offenders(files: { name: string; text: string }[]): string[] {
  const bad: string[] = [];
  for (const f of files) {
    for (const m of f.text.matchAll(CALL)) {
      let depth = 1;
      let i = (m.index ?? 0) + m[0].length;
      const start = i;
      for (; i < f.text.length && depth > 0; i++) {
        if (f.text[i] === "(") depth++;
        else if (f.text[i] === ")") depth--;
      }
      if (!/selfApprove:\s*true\b/.test(f.text.slice(start, i))) bad.push(f.name);
    }
  }
  return bad;
}

function productionFiles(dir: string): { name: string; text: string }[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "testing" ? [] : productionFiles(p);
    if (!p.endsWith(".ts") || p.endsWith(".spec.ts") || e.name === "refund-writer.ts") return [];
    return [{ name: path.relative(SRC_ROOT, p), text: fs.readFileSync(p, "utf8") }];
  });
}

describe("refund payout stays one step", () => {
  it("recordRefund is called only with selfApprove: true", () => {
    const files = productionFiles(SRC_ROOT);
    expect(files.some((f) => /recordRefund\(/.test(f.text))).toBe(true);
    expect(offenders(files)).toEqual([]);
  });

  it("the scan catches a call that passes selfApprove: false", () => {
    const fixture = { name: "x.ts", text: "await recordRefund(prisma, { selfApprove: false });" };
    expect(offenders([fixture])).toEqual(["x.ts"]);
  });
});
