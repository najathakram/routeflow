/**
 * W-1503 H-3 (SA-1549 D2, R13): every `invoicePayment.delete` / `.deleteMany` site in `apps/api/src` and
 * `apps/api/scripts`, with its class. After H-3 a staff Delete is a void (`voidPaymentInTx`), so no site deletes a
 * confirmed payment on a person's say-so. After W-1503 K3 every release goes through the one door (1 RELEASE) and only
 * the tenant data reset and the demo reseed (2 TEARDOWN) delete a row directly.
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
  "src/invoices/payment-row-writer.ts": [
    "RELEASE: the one door (releasePaymentRowInTx): a payment.released row, then the delete (W-1503 K3). Callers: credit note un-applied (2), invoice revert, order-delete teardown, re-import replace; LATER H-7 turns it into a VOID",
  ],
  "src/system-config/settings.controller.ts": ["TEARDOWN: tenant data reset"],
  "scripts/demo-seed.js": ["TEARDOWN: demo reseed"],
};
const TOTAL = 3;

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

  it(`the total is ${TOTAL} (1 RELEASE door + 2 TEARDOWN); a staff delete is not one of them`, () => {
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

/**
 * W-1503 K3: the delete lives in one door, so each CALLER of `releasePaymentRowInTx(` is pinned here with the guard that
 * runs before it (the marker must appear in the file, before the call). An added caller fails until it is listed.
 */
describe("callers of releasePaymentRowInTx (W-1503 K3)", () => {
  const CALLERS: Record<string, { calls: number; guard: string; why: string }> = {
    "src/credit-notes/credit-notes.service.ts": {
      calls: 1,
      guard: "assertRestoreOpen",
      why: "releaseOrShrinkPaymentInTx, called after assertRestoreOpen by both restore methods (below)",
    },
    "src/invoices/invoice-void-tx.ts": {
      calls: 1,
      guard: "assertNotWrittenOff",
      why: "the wallet release of the invoice void, after the early written-off read and before the atomic claim",
    },
    "src/orders/order-delete-invoices.ts": {
      calls: 1,
      guard: "assertNoUnspentSourcedCredits",
      why: "order-delete teardown: lockInvoicesForOrderDelete applied the money rule first; assertNoWriteOffHistory runs later in the same transaction (deleteOrderInvoice) and rolls the release back",
    },
    "src/import/import.service.ts": {
      calls: 1,
      guard: "importPaymentRefusal",
      why: "the zoho-import placeholder of an invoice that passed importPaymentRefusal, nothing else",
    },
  };
  const callRe = /(?<![\w.])releasePaymentRowInTx\(/g;
  const callers: Record<string, string> = {};
  for (const f of files(path.join(API_ROOT, "src"))) {
    const code = stripComments(fs.readFileSync(f, "utf8"));
    const rel = path.relative(API_ROOT, f).split(path.sep).join("/");
    if (rel.endsWith("payment-row-writer.ts")) continue; // the door itself
    if ((code.match(callRe) ?? []).length) callers[rel] = code;
  }

  it("every caller is listed, with its call count and a guard before the call", () => {
    const got = Object.fromEntries(
      Object.entries(callers).map(([f, c]) => [f, (c.match(callRe) ?? []).length]),
    );
    expect(got).toEqual(Object.fromEntries(Object.entries(CALLERS).map(([f, v]) => [f, v.calls])));
    for (const [f, v] of Object.entries(CALLERS)) {
      const c = callers[f];
      expect({
        f,
        // credit notes: the helper sits above assertRestoreOpen in the file; its order is pinned per method below
        guarded:
          c.indexOf(v.guard) >= 0 &&
          (f.includes("credit-notes") || c.indexOf(v.guard) < c.search(callRe)),
      }).toEqual({ f, guarded: true });
    }
  });

  it("credit notes: the helper is called exactly twice, after assertRestoreOpen in both restore methods", () => {
    const c = callers["src/credit-notes/credit-notes.service.ts"];
    expect(c.match(/this\.releaseOrShrinkPaymentInTx\(/g)).toHaveLength(2);
    for (const m of ["restoreCreditFromPaymentInTx", "restoreAdvanceFromPaymentInTx"]) {
      const body = c.slice(c.indexOf(`private async ${m}(`));
      expect(body.indexOf("this.assertRestoreOpen(")).toBeGreaterThan(-1);
      expect(body.indexOf("this.assertRestoreOpen(")).toBeLessThan(
        body.indexOf("this.releaseOrShrinkPaymentInTx("),
      );
    }
  });
});
