/**
 * W-1503 K2a: the scripts that create InvoicePayment rows stamp SYSTEM as a literal (they have no signed-in user).
 */
import * as fs from "fs";
import * as path from "path";

const SCRIPTS = path.resolve(__dirname, "../../scripts");
const CREATES: Array<[string, RegExp]> = [
  ["backfill-invoice-payments.js", /invoicePayment\.create\(/g],
  ["demo-seed.js", /invoicePayment\.create\(/g],
  ["e2e-seed.js", /payments:\s*\{\s*create:/g],
];

describe("script InvoicePayment creates stamp SYSTEM (K2a)", () => {
  it("each script InvoicePayment create stamps recordedVia SYSTEM", () => {
    let stamped = 0;
    for (const [file, re] of CREATES) {
      const text = fs.readFileSync(path.join(SCRIPTS, file), "utf8");
      const at = [...text.matchAll(re)];
      expect({ file, creates: at.length }).toEqual({ file, creates: 1 });
      const window = text.slice(at[0].index, at[0].index! + 900);
      if (/recordedVia:\s*"SYSTEM"/.test(window) && /recordedById:\s*null/.test(window)) stamped++;
    }
    expect(stamped).toBe(3);
  });
});
