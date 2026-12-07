/**
 * W-1504 PR3: every file in `apps/api/src` that writes a ledger row (payment, credit note, vendor bill and bill
 * payment, supplier credit, advance, stock movement) must also write an audit row through `writeAuditEvent`
 * (`audit/audit-event.ts`), directly or through one of its wrappers.
 *
 * Discovery is structural, not a hand list: a WRITER is any non-spec, non-`testing/` file with a prisma
 * create/createMany/update/updateMany/upsert/delete/deleteMany call on a ledger model accessor (LEDGER_MODELS, from
 * the prisma schema; there is no Refund model, a refund is a credit note or a payment). A WRAPPER is an export whose
 * body calls `writeAuditEvent(`, found by scanning every file. A writer is AUDITED when it calls `writeAuditEvent(` or
 * a wrapper. KNOWN LIMIT (lead ruling): the grain is the file, so a new unaudited write in a file that already has an
 * audit call is not caught; per-function scanning is a later step. A direct `writeAuditEvent(` in a non-ledger audit
 * domain (NON_LEDGER_AUDIT) does not count either.
 *
 * Shrink-only (as `payment-delete-inventory.spec.ts`): UNAUDITED lists today's writers with no audit call. A new
 * unaudited writer fails; a listed writer that gains the audit must leave the list; a listed path that no longer
 * writes or exists must leave it. Comment lines are not counted; the probe proves the scanner sees each shape (L-377).
 */

import * as fs from "fs";
import * as path from "path";

const API_ROOT = path.resolve(__dirname, "../..");
const LEDGER_MODELS = [
  "payment",
  "invoicePayment",
  "advancePayment",
  "creditNote",
  "creditNoteItem",
  "orderCreditNote",
  "vendorBill",
  "vendorBillItem",
  "billPayment",
  "supplierCredit",
  "stockMovement",
];

/** Audit helpers of non-ledger domains: calling one is not an audit of a ledger write (cost, people, settings). */
const NON_LEDGER_AUDIT = ["src/products/", "src/users/", "src/system-config/"];

/**
 * Writers whose writes are NOT money events. May only grow with a lead GO. Each entry must still exist and still write.
 */
const NOT_LEDGER_EVENTS: Record<string, string> = {
  "src/invoices/payment-image.ts":
    "invoicePayment.update/updateMany: attaches a proof image, no money moves",
  "src/suppliers/suppliers.service.ts":
    "stockMovement.updateMany: supplier re-link on movements, no quantity or cost change",
  "src/inventory/b562-repair/d2-repair.ts": "stockMovement.create: one-off B562 repair script",
};

/** Today's money-event writers with no audit call. Shrink-only. */
const UNAUDITED: Record<string, string> = {
  // W-1504 PR2 (PC) adds the audit row and removes this entry
  "src/inventory/inventory.service.ts":
    "stockMovement.create: the stock adjust (a cost-audit helper is not a stock audit)",
  // Its tenant-reset payment deletes have no ledger audit row (its writeAuditEvent calls are settings audits)
  "src/system-config/settings.controller.ts":
    "payment/invoicePayment.deleteMany: tenant data reset",
  "src/credit-notes/sourced-credit-guard.ts": "creditNote.updateMany: sourced-credit guard flag",
  "src/invoices/kept-invoice-lines.ts": "creditNoteItem.updateMany: kept-line relink",
  "src/import/import.service.ts": "invoicePayment.create/deleteMany: bulk import and re-import",
  "src/orders/orders.service.ts": "payment/invoicePayment.deleteMany: order delete teardown",
  "src/payment-requests/connect-charge-review.service.ts":
    "advancePayment.updateMany: connect charge review",
  "src/returns/inline-returns.service.ts": "orderCreditNote.create/deleteMany: inline return link",
  "src/returns/return-undo.ts": "orderCreditNote.deleteMany: return undo link",
};
const LISTED = { ...NOT_LEDGER_EVENTS, ...UNAUDITED };

const stripComments = (src: string) =>
  src
    .split("\n")
    .map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? "" : l))
    .join("\n");

const WRITE = new RegExp(
  `\\.(${LEDGER_MODELS.join("|")})\\s*\\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\\s*\\(`,
  "g",
);
const writes = (src: string) => (stripComments(src).match(WRITE) ?? []).length;
const callsAudit = (rel: string, src: string) =>
  !NON_LEDGER_AUDIT.some((p) => rel.startsWith(p)) &&
  /\bwriteAuditEvent\s*\(/.test(stripComments(src));

/**
 * Exported names whose body calls `writeAuditEvent(`, or (to a fixpoint) a wrapper: another export, or a local helper
 * of the same file (`invoice-audit.ts` goes through a local `write`). `{ exported name -> file }`.
 */
function wrapperMap(srcs: Array<{ rel: string; src: string }>): Map<string, string> {
  const decls = srcs.flatMap((f) =>
    stripComments(f.src)
      .split(/^(?=(?:export\s+)?(?:async\s+)?(?:function|const)\s+\w+)/m)
      .map((body) => {
        const m = /^(export\s+)?(?:async\s+)?(?:function|const)\s+(\w+)/.exec(body);
        return m ? { file: f.rel, body, name: m[2], exported: !!m[1] } : null;
      })
      .filter(
        (d): d is NonNullable<typeof d> =>
          !!d &&
          d.file !== "src/audit/audit-event.ts" &&
          !NON_LEDGER_AUDIT.some((p) => d.file.startsWith(p)),
      ),
  );
  const found = new Set<string>(); // `file|name`
  const callsIn = (d: (typeof decls)[number], n: string) =>
    new RegExp(`\\b${n}\\s*\\(`).test(d.body);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of decls) {
      if (found.has(`${d.file}|${d.name}`)) continue;
      const hit =
        /\bwriteAuditEvent\s*\(/.test(d.body) ||
        decls.some(
          (w) =>
            w.name !== d.name &&
            found.has(`${w.file}|${w.name}`) &&
            (w.exported || w.file === d.file) &&
            callsIn(d, w.name),
        );
      if (hit) (found.add(`${d.file}|${d.name}`), (grew = true));
    }
  }
  return new Map(
    decls
      .filter((d) => d.exported && found.has(`${d.file}|${d.name}`))
      .map((d) => [d.name, d.file]),
  );
}

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory())
      return ["testing", "node_modules", "dist"].includes(e.name) ? [] : files(p);
    return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) ? [p] : [];
  });
}

const rel = (f: string) => path.relative(API_ROOT, f).split(path.sep).join("/");

describe("ledger writers write an audit row (W-1504 PR3)", () => {
  const all = files(path.join(API_ROOT, "src")).map((f) => ({
    rel: rel(f),
    src: fs.readFileSync(f, "utf8"),
  }));
  const wrapperNames = [...wrapperMap(all).keys()];
  const audited = (f: { rel: string; src: string }) =>
    callsAudit(f.rel, f.src) ||
    wrapperNames.some((n) => new RegExp(`\\b${n}\\s*\\(`).test(stripComments(f.src)));
  const writers = all.filter((f) => writes(f.src) > 0);

  it("discovery sees the known audited writers and wrappers", () => {
    expect(wrapperNames.length).toBeGreaterThan(10);
    const names = writers.map((w) => w.rel);
    expect(names).toEqual(
      expect.arrayContaining([
        "src/vendor-bills/vendor-bills.service.ts",
        "src/credit-notes/credit-notes.service.ts",
        "src/invoices/payment-void-tx.ts",
        "src/inventory/inventory.service.ts",
      ]),
    );
  });

  it("every writer not on a list calls writeAuditEvent or a wrapper", () => {
    const missing = writers.filter((w) => !audited(w) && !(w.rel in LISTED)).map((w) => w.rel);
    expect({
      "writes a ledger row, no audit call (audit it, or list it in UNAUDITED)": missing,
    }).toEqual({
      "writes a ledger row, no audit call (audit it, or list it in UNAUDITED)": [],
    });
  });

  it("a listed writer that now audits is removed from its list (shrink-only)", () => {
    const stale = writers.filter((w) => w.rel in LISTED && audited(w)).map((w) => w.rel);
    expect(stale).toEqual([]);
  });

  it("a file is on one list only", () => {
    expect(Object.keys(NOT_LEDGER_EVENTS).filter((p) => p in UNAUDITED)).toEqual([]);
  });

  it.each([
    ["NOT_LEDGER_EVENTS", NOT_LEDGER_EVENTS],
    ["UNAUDITED", UNAUDITED],
  ])("every %s path still exists and still writes a ledger row", (_name, list) => {
    const live = new Set(writers.map((w) => w.rel));
    expect(Object.keys(list).filter((p) => !live.has(p))).toEqual([]);
  });

  it("probe: the scanner sees each write shape, skips comments, and finds wrappers (L-377)", () => {
    const shapes = [
      `await tx.payment.update({ where: { id } });`,
      `await this.prisma.billPayment.createMany({ data });`,
      `await tx.stockMovement\n  .create({ data });`,
      `// await tx.payment.update({ where: { id } });`,
      `await tx.invoice.update({ where: { id } });`,
    ];
    expect(shapes.map(writes)).toEqual([1, 1, 1, 0, 0]);
    const probe = wrapperMap([
      {
        rel: "a.ts",
        src: `const write = (tx) => writeAuditEvent(tx, e);\nexport function auditIt(tx) {\n  return write(tx);\n}\nexport const plain = 1;`,
      },
      {
        rel: "b.ts",
        src: `export const auditTwo = (tx) =>\n  auditIt(tx);\n// export const ghost = () => writeAuditEvent(x);`,
      },
    ]);
    expect([...probe.keys()].sort()).toEqual(["auditIt", "auditTwo"]);
  });
});
