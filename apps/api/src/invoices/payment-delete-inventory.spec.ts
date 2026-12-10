/**
 * W-1503 H-3 (SA-1549 D2, R13): every `invoicePayment.delete` / `.deleteMany` site in `apps/api/src` and
 * `apps/api/scripts`, with its class. After H-3 a staff Delete is a void (`voidPaymentInTx`), so no site deletes a
 * confirmed payment on a person's say-so: 4 TEARDOWN (the whole parent goes) and 3 UNAPPLY (an applied advance or credit
 * note is taken back, balance restored; LATER H-7).
 *
 * Shrink-only: a new site fails here. Removing one means lowering its row in the same PR. `advancePayment.delete*`
 * is held at 0. Comment lines, `*.spec.ts`, `*.test.ts` and `testing/` helpers are not counted. The probe at the end
 * proves the scanner sees each call shape (L-377).
 */

import * as fs from "fs";
import * as path from "path";

const API_ROOT = path.resolve(__dirname, "../..");

/** Each site per file, in source order, with its class. */
const SITES: Record<string, string[]> = {
  "src/invoices/invoice-void-tx.ts": [
    "UNAPPLY: advance use removed on an invoice revert, balance restored (LATER H-7)",
  ],
  "src/credit-notes/credit-notes.service.ts": [
    "UNAPPLY: credit note un-applied (LATER H-7)",
    "UNAPPLY: credit note un-applied, second path (LATER H-7)",
  ],
  "src/orders/order-delete-invoices.ts": [
    "TEARDOWN: order delete, behind assertNoUnspentSourcedCredits (moved verbatim out of orders.service.ts, W-1503 K0)",
  ],
  "src/import/import.service.ts": ["TEARDOWN: a re-import replaces its own row"],
  "src/system-config/settings.controller.ts": ["TEARDOWN: tenant data reset"],
  "scripts/demo-seed.js": ["TEARDOWN: demo reseed"],
};
const TOTAL = 7;

const stripComments = (src: string) =>
  src
    .split("\n")
    .map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? "" : l))
    .join("\n");

const count = (src: string, model: string) =>
  (stripComments(src).match(new RegExp(`\\.${model}\\s*\\.(delete|deleteMany)\\s*\\(`, "g")) ?? [])
    .length;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory())
      return ["testing", "node_modules", "dist"].includes(e.name) ? [] : files(p);
    return /\.(ts|js|mjs|cjs)$/.test(e.name) && !/\.(spec|test)\.[tj]s$/.test(e.name) ? [p] : [];
  });
}

describe("InvoicePayment delete sites (H-3)", () => {
  const found: Record<string, number> = {};
  let advanceSites = 0;
  for (const f of [
    ...files(path.join(API_ROOT, "src")),
    ...files(path.join(API_ROOT, "scripts")),
  ]) {
    const src = fs.readFileSync(f, "utf8");
    const rel = path.relative(API_ROOT, f).split(path.sep).join("/");
    const n = count(src, "invoicePayment");
    if (n) found[rel] = n;
    advanceSites += count(src, "advancePayment");
  }

  it("every delete site is listed, with its count per file", () => {
    const expected = Object.fromEntries(Object.entries(SITES).map(([f, s]) => [f, s.length]));
    expect(found).toEqual(expected);
  });

  it(`the total is ${TOTAL} (4 TEARDOWN + 3 UNAPPLY); a staff delete is not one of them`, () => {
    expect(Object.values(found).reduce((a, b) => a + b, 0)).toBe(TOTAL);
  });

  it("no advancePayment delete site", () => {
    expect(advanceSites).toBe(0);
  });

  it("probe: the scanner counts each call shape and skips comments (L-377)", () => {
    const shapes = [
      `await tx.invoicePayment.delete({ where: { id } });`,
      `await prisma.invoicePayment.deleteMany({ where: {} });`,
      `await tx.invoicePayment\n  .delete({ where: { id } });`,
      `// await tx.invoicePayment.delete({ where: { id } });`,
    ];
    expect(shapes.map((s) => count(s, "invoicePayment"))).toEqual([1, 1, 1, 0]);
  });
});
