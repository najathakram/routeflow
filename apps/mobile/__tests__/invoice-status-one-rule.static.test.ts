import * as fs from "fs";
import * as path from "path";

/**
 * W-1470 (S-10, R-517 M2), shrink-only: mobile reads an invoice status through ONE file, `lib/invoice-status-pill.ts`.
 * A `case "SENT":` or `case "OVERDUE":` anywhere else is a second status-to-pill switch that skips the shared table
 * (the credit-note invoice picker kept one). Mirrors the web scan `invoice-status-one-rule.static.test.ts`.
 */
const MOBILE = path.resolve(__dirname, "..");
const ONE_FILE = "lib/invoice-status-pill.ts";
const ROOTS = ["app", "lib", "components", "hooks", "store", "utils"];

/** Other entities whose own status enum also has SENT or OVERDUE. Each path needs a reason; never add an invoice screen. */
const OTHER_ENTITY: Record<string, string> = {
  "app/(operator)/purchase-orders/[id].tsx":
    "purchase order status (DRAFT/SENT/PARTIAL/RECEIVED/CLOSED)",
  "lib/po-list-logic.ts": "purchase order status pill",
  "lib/vendor-bill-logic.ts": "vendor bill status (RECEIVED/PARTIAL/PAID/OVERDUE/VOID)",
  "lib/estimates-logic.ts": "estimate status (DRAFT/SENT/ACCEPTED/DECLINED)",
};
const INVOICE_CASE = /case\s+["'`](SENT|OVERDUE)["'`]\s*:/;

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "__tests__") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name)) out.push(full);
  }
  return out;
}

const hitsOf = (): string[] => {
  const hits: string[] = [];
  for (const root of ROOTS) {
    for (const file of walk(path.join(MOBILE, root))) {
      const rel = path.relative(MOBILE, file).split(path.sep).join("/");
      if (rel === ONE_FILE) continue;
      if (INVOICE_CASE.test(fs.readFileSync(file, "utf8"))) hits.push(rel);
    }
  }
  return hits.sort();
};

describe("one mobile invoice status rule (W-1470 S-10)", () => {
  it("no screen outside lib/invoice-status-pill.ts switches on an invoice status", () => {
    expect(hitsOf().filter((rel) => !(rel in OTHER_ENTITY))).toEqual([]);
  });

  it("every other-entity exemption still holds a switch (a stale entry is deleted, not kept)", () => {
    expect(Object.keys(OTHER_ENTITY).filter((rel) => !hitsOf().includes(rel))).toEqual([]);
  });

  // R-517 M3: the detail screen and its sibling rows omitted the server's overdue flag, so a past-due Sent invoice read
  // brand "Sent" there and red "Overdue" on the list. A call that passes only `<row>.status` is that omission. (The buyer list keeps master's status-only words, Q3, so it is not scanned.)
  it("every staff screen passes the server's isOverdue flag with the status to the pill", () => {
    const status = /staffInvoicePill\(\s*[\w.?]+\.status\s*\)/;
    const hits: string[] = [];
    for (const root of ROOTS) {
      for (const file of walk(path.join(MOBILE, root))) {
        const rel = path.relative(MOBILE, file).split(path.sep).join("/");
        if (status.test(fs.readFileSync(file, "utf8"))) hits.push(rel);
      }
    }
    expect(hits.sort()).toEqual([]);
  });
});
