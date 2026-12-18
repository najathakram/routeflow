import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * W-1476 (panel 2026-12-18): `bodyAccountRows` is evidence of what one email body printed. Nothing reads it back: a PDF,
 * reprint, statement or web reader would turn it into the archived original the owner ruled out (11-30 Q5, 12-01 box 3),
 * so a reader needs a new owner yes. Only the writer and the send path may name it.
 */
const SRC = join(__dirname, "..");
const ALLOWED = new Set(["invoices/invoice-send-state.ts", "invoices/invoices.service.ts"]);

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files(full, out);
    else if (/\.ts$/.test(name) && !/\.(spec|test)\.ts$/.test(name)) out.push(full);
  }
  return out;
}

describe("bodyAccountRows has no reader (W-1476)", () => {
  it("bodyAccountRows is referenced only by invoice-send-state.ts and invoices.service.ts", () => {
    const named = files(SRC)
      .filter((f) => readFileSync(f, "utf8").includes("bodyAccountRows"))
      .map((f) => relative(SRC, f).replace(/\\/g, "/"))
      .filter((rel) => rel !== "audit/audit-actions.constant.ts"); // the meta shape note
    expect(named.filter((rel) => !ALLOWED.has(rel))).toEqual([]);
  });
});
