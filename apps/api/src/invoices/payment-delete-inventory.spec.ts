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
import * as ts from "typescript";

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
 * W-1503 K3: the delete lives in one door, so every file that names `releasePaymentRowInTx` in code is pinned here. Each
 * import form (named, aliased, namespace, re-export, `door["..."]`) has to write the name, so none of them hides a caller.
 * Each path names the function, the guard that runs first in that function's own body, and the release call.
 */
describe("callers of releasePaymentRowInTx (W-1503 K3)", () => {
  type Path = { fn: string; guard: string; release: string };
  const CALLERS: Record<string, { uses: number; paths: Path[]; why: string }> = {
    "src/credit-notes/credit-notes.service.ts": {
      uses: 2,
      paths: ["restoreCreditFromPaymentInTx", "restoreAdvanceFromPaymentInTx"].map((m) => ({
        fn: m,
        guard: "await this.assertRestoreOpen(",
        release: "this.releaseOrShrinkPaymentInTx(",
      })),
      why: "both restore methods, through releaseOrShrinkPaymentInTx",
    },
    "src/invoices/delete-cancels-sale.ts": {
      uses: 2,
      paths: [
        {
          fn: "releaseStoreCredit",
          guard: "if (rows.length === 0 || rows.some(other)) return;",
          release: "await releasePaymentRowInTx(",
        },
      ],
      why: "store-credit rows only, on a draft being deleted; any money or voided row returns first",
    },
    "src/invoices/invoice-void-tx.ts": {
      uses: 2,
      paths: [
        {
          fn: "voidInvoiceAndAuditInTx",
          guard: "assertNotWrittenOff(",
          release: "await releaseWalletApplicationsInTx(",
        },
      ],
      why: "the wallet release of the invoice void, after the early written-off read and before the atomic claim",
    },
    "src/orders/order-delete-invoices.ts": {
      uses: 2,
      paths: [
        {
          fn: "teardownOrderInvoicesInTx",
          guard: "await assertNoUnspentSourcedCredits(",
          release: "await releasePaymentRowInTx(",
        },
      ],
      why: "order-delete teardown: lockInvoicesForOrderDelete applied the money rule first; assertNoWriteOffHistory runs later in the same transaction (deleteOrderInvoice) and rolls the release back",
    },
    "src/import/import.service.ts": {
      uses: 2,
      paths: [
        {
          fn: "importPayments",
          guard: "if (refused) throw new ImportRowRefused(refused)",
          release: "await releasePaymentRowInTx(",
        },
      ],
      why: "the zoho-import placeholder of an invoice that passed importPaymentRefusal, nothing else",
    },
  };
  const DOOR = "releasePaymentRowInTx";
  const parse = (code: string) =>
    ts.createSourceFile("x.ts", code, ts.ScriptTarget.Latest, /* setParentNodes */ true);
  const walk = (n: ts.Node, visit: (n: ts.Node) => void): void => {
    visit(n);
    ts.forEachChild(n, (c) => walk(c, visit));
  };
  /** Every identifier or string that is the door's name; comments are not nodes. */
  const uses = (code: string) => {
    if (!code.includes(DOOR)) return 0;
    let n = 0;
    walk(parse(code), (x) => {
      if ((ts.isIdentifier(x) || ts.isStringLiteralLike(x)) && x.text === DOOR) n++;
    });
    return n;
  };
  /** `fn`'s own body, to its closing brace: a guard in the next function down does not count. */
  const bodyOf = (code: string, fn: string) => {
    let body = "";
    walk(parse(code), (x) => {
      if ((ts.isFunctionDeclaration(x) || ts.isMethodDeclaration(x)) && x.body)
        if (x.name?.getText() === fn) body = x.body.getText();
    });
    return body;
  };
  const guarded = (code: string, p: Path) => {
    const body = bodyOf(code, p.fn);
    const guard = body.indexOf(p.guard);
    return guard > 0 && guard < body.indexOf(p.release);
  };
  const callers: Record<string, string> = {};
  for (const f of files(path.join(API_ROOT, "src"))) {
    const code = stripComments(fs.readFileSync(f, "utf8"));
    const rel = path.relative(API_ROOT, f).split(path.sep).join("/");
    if (rel === "src/invoices/payment-row-writer.ts") continue; // the door itself
    if (uses(code)) callers[rel] = code;
  }

  it("every file that names the door is listed, with its number of uses", () => {
    expect(Object.fromEntries(Object.entries(callers).map(([f, c]) => [f, uses(c)]))).toEqual(
      Object.fromEntries(Object.entries(CALLERS).map(([f, v]) => [f, v.uses])),
    );
  });

  it.each(Object.entries(CALLERS).flatMap(([f, v]) => v.paths.map((p) => [f, p.fn, p] as const)))(
    "%s: %s runs its guard before the release",
    (f, _fn, p) => {
      expect(guarded(callers[f], p)).toBe(true);
      // The probe: the same code with that guard call taken out is seen, whatever the import lines say.
      const body = bodyOf(callers[f], p.fn);
      const without = callers[f].replace(body, () => body.replace(p.guard, "void ("));
      expect(guarded(without, p)).toBe(false);
    },
  );

  it("credit notes: the helper that releases has exactly those two callers", () => {
    const c = callers["src/credit-notes/credit-notes.service.ts"];
    expect(c.match(/this\.releaseOrShrinkPaymentInTx\(/g)).toHaveLength(2);
  });

  it.each([
    ["named", `import { releasePaymentRowInTx } from "./payment-row-writer";`],
    ["aliased", `import { releasePaymentRowInTx as drop } from "./payment-row-writer"; drop(tx);`],
    ["namespace", `import * as d from "./payment-row-writer"; d.releasePaymentRowInTx(tx);`],
    ["computed", `import * as d from "./payment-row-writer"; d["releasePaymentRowInTx"](tx);`],
    ["re-export", `export { releasePaymentRowInTx as drop } from "./payment-row-writer";`],
  ])("probe: a new caller with a %s import is counted", (_form, code) => {
    expect(uses(code)).toBe(1);
  });

  it("probe: a comment is not a use, and a guard outside the function does not count", () => {
    expect(uses(`const a = 1; // releasePaymentRowInTx\n/* releasePaymentRowInTx */`)).toBe(0);
    const p = { fn: "a", guard: "guard(", release: "release(" };
    expect(guarded(`function a() { guard(); release(); }`, p)).toBe(true);
    expect(guarded(`function a() { release(); } function b() { guard(); release(); }`, p)).toBe(
      false,
    );
    expect(guarded(`function a() { release(); guard(); }`, p)).toBe(false);
  });
});
