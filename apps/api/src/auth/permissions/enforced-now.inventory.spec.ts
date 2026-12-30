import * as fs from "fs";
import * as path from "path";
import { ENFORCED_NOW } from "./enforced-now";
import { STAFF_CAPABILITY_RULES } from "./staff-capabilities";
import { ALL_PERMISSION_GROUPS } from "./operator-permissions.service";
import { callArgs } from "./inventory-helpers";

/**
 * W-1496 T0-web (L-406): the permissions view tells the dialog what already takes effect in any mode (`ENFORCED_NOW`).
 * Every non-spec file that reads the deny list (`operatorDeniedGroups`) or asks `staffMay` is listed here against the
 * group it enforces; a new call site is a reviewed change to this map AND to `ENFORCED_NOW`.
 */
const SRC = path.resolve(__dirname, "../..");
const SITE_GROUP: Record<string, string> = {
  "audit/audit.controller.ts": "PRICING",
  "common/cost-read-viewer.ts": "PRICING",
  "auth/permissions/price-edit-answer.ts": "PRICING",
  "auth/permissions/price-edit.ts": "PRICING",
  "customers/balance-access.ts": "FINANCE",
  "customers/customer-price-history.controller.ts": "ORDERS",
  "inventory/inventory.service.ts": "PRICING",
  "inventory/stock-reset.service.ts": "PRICING",
  "invoices/correction/mirror-door.ts": "ORDERS", // and FINANCE
  "invoices/issued-edit-permission.ts": "FINANCE",
  "invoices/moved-prices.ts": "PRICING",
  "invoices/payment-allocation.service.ts": "FINANCE",
  "orders/counter-sale/counter-sale.service.ts": "PRICING",
  "orders/counter-sale/till-permission.guard.ts": "COUNTER",
  "orders/fulfil-path-resolver.ts": "COUNTER",
  "orders/order-date.ts": "ORDERS",
  "products/products.service.ts": "PRICING",
  "refunds/refunds.controller.ts": "FINANCE",
  "returns/cash-left.ts": "FINANCE",
  "sales-facts/product-insights.controller.ts": "PRICING",
  "selling-restrictions/restriction-warning.ts": "ORDERS",
  "selling-restrictions/selling-restrictions.service.ts": "ORDERS",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name)) out.push(full);
  }
  return out;
}

const callSites = (): string[] =>
  walk(SRC)
    .filter((f) => {
      const src = fs.readFileSync(f, "utf8");
      return callArgs(src, "operatorDeniedGroups").length + callArgs(src, "staffMay").length > 0;
    })
    .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
    .sort();

describe("ENFORCED_NOW inventory (W-1496 T0-web)", () => {
  it("F17: Use the counter till and Void a counter sale are listed under COUNTER, not ORDERS (W-2229)", () => {
    const actionsOf = (g: string) => ENFORCED_NOW.find((e) => e.group === g)?.actions ?? [];
    expect(actionsOf("COUNTER")).toEqual(["Use the counter till", "Void a counter sale"]);
    expect(actionsOf("ORDERS")).toEqual([
      "Sell a restricted product with a reason",
      "Set an order date",
    ]);
  });

  it("every file that calls operatorDeniedGroups or staffMay outside a spec maps to an ENFORCED_NOW entry", () => {
    const entries = new Set(ENFORCED_NOW.map((e) => e.group));
    const unmapped = callSites().filter((f) => !entries.has(SITE_GROUP[f] as never));
    expect(unmapped).toEqual([]);
  });

  it("the map names no file that no longer calls either function", () => {
    expect(Object.keys(SITE_GROUP).filter((f) => !callSites().includes(f))).toEqual([]);
  });

  it("every STAFF_CAPABILITY_RULES group has an entry and no entry names an unknown group", () => {
    const entryGroups = ENFORCED_NOW.map((e) => e.group as string);
    const ruleGroups = new Set(Object.values(STAFF_CAPABILITY_RULES).map((r) => r.group as string));
    for (const g of ruleGroups) expect(entryGroups).toContain(g);
    for (const g of entryGroups) expect(ALL_PERMISSION_GROUPS as readonly string[]).toContain(g);
    expect(new Set(entryGroups).size).toBe(entryGroups.length);
    for (const e of ENFORCED_NOW) expect(e.actions.length).toBeGreaterThan(0);
  });
});
