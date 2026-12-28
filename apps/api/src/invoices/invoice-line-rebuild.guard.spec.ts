import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * REG-B1600 guard (OP-7, count-pinned, shrink-only). An order-derived rebuild that deletes and re-creates invoice lines
 * leaves the credit-note and return citations of an unchanged line pointing at a deleted id (B1594, B1600). Every
 * rebuild goes through `rebuildKeptItems`; every other `invoiceItem.deleteMany` in src is a whole-invoice teardown or
 * the invoice door's keep-in-place edit. A new delete site fails here: route it through `rebuildKeptItems`, or pin it
 * with a reason.
 */
const PINS: Record<string, number> = {
  "invoices/invoices.service.ts": 2, // update keep-in-place (matched rows stay), deleteInvoice teardown
  "invoices/kept-invoice-lines.ts": 1, // rebuildKeptItems itself
  "invoices/partial-price-follow.ts": 1, // W-2667: an open draft's rows of goods a full list left out; a draft a credit holds keeps them
  "invoices/update-from-order.ts": 1, // staff Update from order: deletes only the chosen rows; a cited line refuses the whole invoice first (CITED)
  "orders/order-delete-invoices.ts": 1, // order delete teardown (moved verbatim out of orders.service.ts, W-1503 K0)
  "orders/order-merge-fold.ts": 1, // merge loser DRAFT teardown
  "customers/customers.service.ts": 2, // customer delete teardowns
  "system-config/settings.controller.ts": 1, // tenant wipe
};

const SRC = join(__dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "testing" && name !== "node_modules") walk(p, out);
    } else if (name.endsWith(".ts") && !name.endsWith(".spec.ts")) out.push(p);
  }
  return out;
}

describe("REG-B1600 guard: invoiceItem.deleteMany sites are pinned", () => {
  it("REG-B1600 guard: no src file gains an invoiceItem.deleteMany beyond its pin", () => {
    const found: Record<string, number> = {};
    for (const f of walk(SRC)) {
      const n = (readFileSync(f, "utf8").match(/invoiceItem\.deleteMany\(/g) ?? []).length;
      if (n > 0) found[relative(SRC, f).split("\\").join("/")] = n;
    }
    // over a pin, or an unpinned file: route the rebuild through rebuildKeptItems
    const over = Object.entries(found).filter(([file, n]) => n > (PINS[file] ?? 0));
    expect(over).toEqual([]);
    // shrink-only: a pin above what the file has left must come down with it
    const stale = Object.entries(PINS).filter(([file, n]) => (found[file] ?? 0) < n);
    expect(stale).toEqual([]);
  });
});
