import * as fs from "node:fs";
import * as path from "node:path";
import {
  INVOICE_CHANGE_CUSTOMER_MODE_KEY,
  SALE_ACTIVE_CUSTOMERS_ONLY_MODE_KEY,
} from "@routeflow/types";
import { CLIENT_SWITCH_KEYS } from "./client-switch-mode";

/**
 * W-1954 A3 (pricing Dec 10, G4: one reader per client switch). The two switch keys are read through `clientSwitchMode` only:
 * the key literals live in billing/client-switch-mode.ts, and the files that read a switch are listed here, so a third reader
 * (or a second way to read the mode) fails this spec instead of drifting.
 */
const SRC = path.resolve(__dirname, "..");
const KEYS = ["invoice_change_customer", "sale_active_customers_only"];
const READERS = new Set(["billing/client-switch-mode.ts", "billing/feature-registry.ts"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".spec.ts")) out.push(p);
  }
  return out;
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

describe("client switch readers census", () => {
  const files = walk(SRC).map((p) => ({ f: rel(p), text: fs.readFileSync(p, "utf8") }));

  it("only the registry and client-switch-mode.ts spell a switch key", () => {
    const spelling = files
      .filter((x) => KEYS.some((k) => x.text.includes(`"${k}"`)))
      .map((x) => x.f);
    expect(spelling.sort()).toEqual([...READERS].sort());
  });

  it("no source reads either switch through getEffectiveMode directly", () => {
    const direct = files
      .filter((x) =>
        /getEffectiveMode\([^)]*(INVOICE_CHANGE_CUSTOMER_KEY|SALE_ACTIVE_CUSTOMERS_ONLY_KEY)/.test(
          x.text,
        ),
      )
      .map((x) => x.f);
    expect(direct).toEqual([]);
  });

  it("the readers of the key constants are the move's switch and me/features, and no one else", () => {
    const users = files
      .filter((x) => /INVOICE_CHANGE_CUSTOMER_KEY|SALE_ACTIVE_CUSTOMERS_ONLY_KEY/.test(x.text))
      .map((x) => x.f)
      .sort();
    expect(users).toEqual([
      "billing/client-switch-mode.ts",
      "invoices/change-customer-switch.ts",
      "tenants/tenants.controller.ts",
    ]);
  });

  it("the move route is the only caller of the move: the invoice controller", () => {
    const callers = files.filter((x) => /customerMove\.move\(/.test(x.text)).map((x) => x.f);
    expect(callers).toEqual(["invoices/invoices.controller.ts"]);
  });

  it("the API's keys equal the shared ones the web reads (L-151: the API owns its copy)", () => {
    expect([...CLIENT_SWITCH_KEYS]).toEqual([
      INVOICE_CHANGE_CUSTOMER_MODE_KEY,
      SALE_ACTIVE_CUSTOMERS_ONLY_MODE_KEY,
    ]);
  });
});
