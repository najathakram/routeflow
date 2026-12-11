/**
 * W-1503 K2a: the scripts that create InvoicePayment rows stamp SYSTEM as a literal (they have no signed-in user).
 */
import * as fs from "fs";
import * as path from "path";
import { PAYMENT_VOID_REASON_VALUES } from "./payment-audit";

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

  it("each repair VOID UPDATE sets voidedAt and voidReason 'REPAIR'", () => {
    const ROOT = path.resolve(SCRIPTS, "../../..");
    const files = [
      path.join(ROOT, "scripts/repair-integrity.mjs"),
      path.join(ROOT, "scripts/repair-f17.mjs"),
    ];
    let voids = 0;
    let stamped = 0;
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      for (const m of text.matchAll(/UPDATE "InvoicePayment"\s+SET status = 'VOID'/g)) {
        voids++;
        const window = text.slice(m.index, m.index! + 220);
        if (/"voidedAt" = now\(\)/.test(window) && /"voidReason" = 'REPAIR'/.test(window))
          stamped++;
        expect(window).not.toMatch(/"voidedById"/); // the repair has no signed-in user: voidedById stays NULL
      }
    }
    expect({ voids, stamped }).toEqual({ voids: 3, stamped: 3 });
  });

  it("'REPAIR' is a PAYMENT_VOID_REASON_VALUES member", () => {
    expect(PAYMENT_VOID_REASON_VALUES as readonly string[]).toContain("REPAIR");
  });
});
