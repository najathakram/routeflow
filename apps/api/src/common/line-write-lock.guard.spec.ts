/**
 * W-2949: writing an order or invoice line locks its product (the foreign-key check) in LINE order, which deadlocks
 * against `lockProductsForStock`. A transaction that writes several product lines calls `lockLineProducts` first. This
 * pins every line writer: a new one fails here until it locks first or says why it need not.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..");
const WRITE =
  /\b(?:items|lineItems):\s*\{\s*(?:create|createMany)\b|\b(?:invoiceItem|orderItem)\.(?:create|createMany|createManyAndReturn|upsert)\s*\(/g;

/** file -> [line-write sites, `lockLineProducts` calls, why any site needs none] */
const PINNED: Record<string, [number, number, string?]> = {
  "bookkeeping/bookkeeping.service.ts": [1, 0, "vendor expense lines"],
  "estimates/estimates.service.ts": [2, 1, "the other site is estimate lines"],
  "import/import.service.ts": [1, 1],
  "inventory/inventory.service.ts": [2, 0, "purchase and bill lines"],
  "invoices/invoice-payments.ts": [1, 0, "a fee line, no product"],
  "invoices/invoices.service.ts": [7, 7],
  "invoices/nsf-fee-invoice.ts": [1, 0, "fee lines, no product"],
  "invoices/order-backsync.ts": [1, 1],
  "invoices/update-from-order.ts": [1, 1],
  "legacy-import/post/opening-poster.ts": [1, 0, "one opening line"],
  "order-templates/order-templates.service.ts": [3, 1, "the other sites are template lines"],
  "orders/merge-unlisted-lines.ts": [1, 0, "an unlisted line, no product"],
  "orders/order-merge-fold.ts": [2, 2],
  "orders/orders.service.ts": [8, 2, "create() and the edit lock once; a door request is one line"],
  "orders/unit-line-edit.ts": [1, 0, "inside the order edit, locked there"],
  "recurring-invoices/recurring-invoices.service.ts": [2, 0, "recurring template lines"],
  "returns/inline-returns.service.ts": [1, 0, "return lines"],
  "returns/returns.service.ts": [1, 0, "return lines"],
  "vendor-bills/vendor-bills.service.ts": [1, 0, "bill lines"],
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "testing" ? [] : sources(path);
    return path.endsWith(".ts") && !path.endsWith("spec.ts") ? [path] : [];
  });
}

describe("W-2949: every order or invoice line writer locks its products first", () => {
  it("matches the pinned writers", () => {
    const found: Record<string, [number, number]> = {};
    for (const path of sources(SRC)) {
      const code = readFileSync(path, "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
      const writes = code.match(WRITE)?.length ?? 0;
      if (writes === 0) continue;
      const file = relative(SRC, path).split("\\").join("/");
      found[file] = [writes, code.match(/\blockLineProducts\(/g)?.length ?? 0];
    }
    expect(found).toEqual(
      Object.fromEntries(Object.entries(PINNED).map(([f, [w, l]]) => [f, [w, l]])),
    );
  });
});
