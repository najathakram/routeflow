/**
 * W-1504 PR3: every file in `apps/api/src` that writes a ledger row (payment, credit note, vendor bill and bill
 * payment, supplier credit, advance, stock movement) must also write an audit row through `writeAuditEvent`
 * (`audit/audit-event.ts`), directly or through one of its wrappers.
 *
 * Discovery is structural, not a hand list: a WRITER is any non-spec, non-`testing/` file with a prisma
 * create/createMany/createManyAndReturn/update/updateMany/updateManyAndReturn/upsert/delete/deleteMany call on a
 * ledger model accessor (LEDGER_MODELS, a hand list of 11 models; there is no Refund model, a refund is a credit note
 * or a payment), or a call to a WRITER HELPER: an exported function whose body writes a ledger row directly
 * (`applyStockMovements` is one) or a pure wrapper around one, and a ledger accessor passed as an argument
 * (`deleteMoneyRecordCas(tx.payment, ...)`, the only such helper today) counts as a write. Discovery stops one hop
 * out: the audit row belongs where the write is made, with the tx and the actor, not in a controller that calls a
 * service, so callers of callers are not writers. A WRAPPER is an export whose body calls `writeAuditEvent(` or
 * another wrapper, found by scanning every file. A writer is AUDITED when it calls `writeAuditEvent(` or a wrapper.
 * KNOWN LIMIT (lead ruling): the grain is the file, so a new unaudited write in a file that already has an audit call
 * is not caught; per-function scanning is a later step. A direct `writeAuditEvent(` in a non-ledger audit domain
 * (NON_LEDGER_AUDIT) does not count either. "Unaudited" means no v1 envelope (`writeAuditEvent`): some listed files
 * write a legacy `auditLog` row. KNOWN LIMITS: nested relation writes and raw SQL on ledger tables have no shape.
 *
 * Shrink-only (as `payment-delete-inventory.spec.ts`): UNAUDITED lists today's writers with no audit call. A new
 * unaudited writer fails; a listed writer that gains the audit must leave the list; a listed path that no longer
 * writes or exists must leave it. Each listed file also pins its write-site count (as `invoice-payment-mutators.spec.ts`
 * does), so a new write in a listed file fails until the count is raised on purpose. Comment lines are not counted; the
 * probe proves the scanner sees each shape (L-377).
 *
 * Partial overlap: `invoices/payment-void-writers.spec.ts` (W-1503 H-2) already pins that every InvoicePayment status
 * writer writes its `payment.*` audit row through payment-audit.ts; this spec is the broader, file-grain version.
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
const NOT_LEDGER_EVENTS: Record<string, [number, string]> = {
  "src/invoices/payment-image.ts": [
    4,
    "invoicePayment.update/updateMany: attaches a proof image, no money moves",
  ],
  "src/suppliers/suppliers.service.ts": [
    1,
    "stockMovement.updateMany: supplier-delete unlink (supplierId: null), no quantity or cost change",
  ],
};

/** Today's ledger writers with no v1 audit envelope (some write a legacy auditLog row). Shrink-only. */
const UNAUDITED: Record<string, [number, string]> = {
  // Its tenant-reset payment deletes have no ledger audit row (its writeAuditEvent calls are settings audits)
  "src/system-config/settings.controller.ts": [
    7,
    "tenant data reset: deleteMany on payment, invoicePayment, creditNote, orderCreditNote, billPayment, vendorBill and vendorBillItem",
  ],
  "src/credit-notes/sourced-credit-guard.ts": [
    1,
    "creditNote.updateMany: sourced-credit guard flag",
  ],
  "src/invoices/kept-invoice-lines.ts": [1, "creditNoteItem.updateMany: kept-line relink"],
  // W-1900: orders.service.ts left this list (shrink-only): it now reaches an audit wrapper through deliveredLineEdit
  // W-1503 K3: order-delete-invoices.ts left it too: its payment-row release writes a payment.released row
  "src/payment-requests/connect-charge-review.service.ts": [
    1,
    "advancePayment.updateMany: connect charge review",
  ],
  "src/returns/inline-returns.service.ts": [
    3,
    "orderCreditNote.create/deleteMany: inline return link; applyStockMovements (~:2126) restocks the return",
  ],
  "src/returns/return-undo.ts": [1, "orderCreditNote.deleteMany: return undo link"],
  "src/returns/sale-credit.ts": [
    1,
    "orderCreditNote.deleteMany: the links of a memo that goes without a new one (its void writes the credit-note.cancelled row)",
  ],
  "src/inventory/stock-movements.ts": [
    1,
    "applyStockMovements itself: the shared stock-movement writer (createManyAndReturn)",
  ],
  "src/inventory/unit-repair/unit-repair.ts": [
    1,
    "appendCostBasisInTx: the one COST_BASIS insert (apply and mirror undo); both callers write their own INVENTORY_UNIT_REPAIR_APPLY / _REVERSE auditLog row in the same transaction",
  ],
  "src/inventory/b562-repair/d2-runner.ts": [1, "calls applyD2InTx (d2-repair cost-basis writer)"],
  "src/orders/order-stock.ts": [
    2,
    "order stock settle/decrement: stock movements via applyStockMovements",
  ],
  "src/orders/order-invoice-delete.ts": [
    1,
    "order invoice delete: calls unlinkSourcedCredits (creditNote.updateMany)",
  ],
  "src/products/pack-intro-apply.ts": [
    2,
    "pack intro: the stock movements, and the W-2159 cost pin COST_BASIS (writes its own cost-changed audit row), via applyStockMovements",
  ],
  "src/products/products.service.ts": [
    1,
    "importFromZoho: the opening PURCHASE stock movement via applyStockMovements",
  ],
  "src/returns/returns-restock.util.ts": [
    1,
    "return restock: stock movements via applyStockMovements",
  ],
  "src/returns/returns.service.ts": [
    1,
    "return restock (~:2312): stock movements via applyStockMovements",
  ],
  "src/inventory/b562-repair/d2-repair.ts": [
    1,
    "stockMovement.create COST_BASIS: one-off B562 cost-ledger repair (legacy auditLog row only)",
  ],
};
const LISTED = { ...NOT_LEDGER_EVENTS, ...UNAUDITED };

const stripComments = (src: string) =>
  src
    .split("\n")
    .map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? "" : l))
    .join("\n");

const WRITE = new RegExp(
  `\\.(${LEDGER_MODELS.join("|")})\\s*\\.(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\\s*\\(`,
  "g",
);
/** A method definition line (`  name(args) {`), which is a declaration, not a call. */
const METHOD_DEF =
  /^\s*(?:(?:public|private|protected|static|async|readonly|abstract)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b)\w+\s*\([^)]*\)\s*(?::\s*[^={;]+)?\{\s*$/;
/** Source with comments and declarations (method definitions) removed, so `name(` matches calls only. */
const calls = (src: string) =>
  stripComments(src)
    .split("\n")
    .filter((l) => !METHOD_DEF.test(l))
    .join("\n");
const callRe = (n: string) => new RegExp(`(?<!function\\s+)\\b${n}\\s*\\(`, "g");
const countCalls = (src: string, n: string) => (calls(src).match(callRe(n)) ?? []).length;

/** Parse top-level declarations. Class/interface/type/enum bodies start their own chunk, so they are never glued on. */
const DECL =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|const|let|var|class|interface|type|enum)\s+(\w+)/;
function decls(srcs: Array<{ rel: string; src: string }>) {
  return srcs.flatMap((f) =>
    stripComments(f.src)
      .split(
        /^(?=(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+\w+)/m,
      )
      .map((body) => {
        const m = DECL.exec(body);
        return m && (m[1] === "function" || m[1] === "const")
          ? { file: f.rel, body, name: m[2], exported: /^export\b/.test(body) }
          : null;
      })
      .filter(
        (d): d is NonNullable<typeof d> =>
          !!d &&
          d.file !== "src/audit/audit-event.ts" &&
          !NON_LEDGER_AUDIT.some((p) => d.file.startsWith(p)),
      ),
  );
}

/**
 * Fixpoint over declarations: a name is found when its body satisfies `seed`, or calls a found export (or a found local
 * helper of the same file: `invoice-audit.ts` goes through a local `write`). `{ exported name -> file }`.
 */
function closure(
  srcs: Array<{ rel: string; src: string }>,
  seed: (body: string) => boolean,
): Map<string, string> {
  const ds = decls(srcs);
  const found = new Set<string>(); // `file|name`
  for (let grew = true; grew;) {
    grew = false;
    for (const d of ds) {
      if (found.has(`${d.file}|${d.name}`)) continue;
      const hit =
        seed(d.body) ||
        ds.some(
          (w) =>
            w.name !== d.name &&
            found.has(`${w.file}|${w.name}`) &&
            (w.exported || w.file === d.file) &&
            countCalls(d.body, w.name) > 0,
        );
      if (hit) (found.add(`${d.file}|${d.name}`), (grew = true));
    }
  }
  return new Map(
    ds.filter((d) => d.exported && found.has(`${d.file}|${d.name}`)).map((d) => [d.name, d.file]),
  );
}

/** A ledger accessor passed as an argument (`deleteMoneyRecordCas(tx.payment, ...)`): the callee writes that ledger. */
const ACCESSOR_ARG = new RegExp(
  `\\(\\s*(?:this\\.)?(?:tx|trx|txn|prisma|db|client)\\.(?:${LEDGER_MODELS.join("|")})\\s*,`,
  "g",
);
const directWrites = (src: string) =>
  (stripComments(src).match(WRITE) ?? []).length +
  (stripComments(src).match(ACCESSOR_ARG) ?? []).length;
const hasAuditCall = (body: string) => /\bwriteAuditEvent\s*\(/.test(body);
/** Exported names whose body calls `writeAuditEvent(`, or (to a fixpoint) a wrapper. */
const wrapperMap = (srcs: Array<{ rel: string; src: string }>) => closure(srcs, hasAuditCall);
/** A pure wrapper is small: a body of at most this many non-blank lines that does little besides forward a call. */
const PURE_WRAPPER_LINES = 6;
/**
 * Exported names whose body writes a ledger row directly, plus (to a fixpoint) pure wrappers around such a helper: the
 * wrapper counts as the helper, so its callers are one hop out. A chain of real callers is not followed (it would make
 * every controller a writer); the guarded class is a new caller of a shared writer such as `applyStockMovements`.
 */
function writerHelperMap(srcs: Array<{ rel: string; src: string }>): Map<string, string> {
  const ds = decls(srcs).filter((d) => d.exported);
  const found = new Map<string, string>(
    ds.filter((d) => directWrites(d.body) > 0).map((d) => [d.name, d.file]),
  );
  for (let grew = true; grew;) {
    grew = false;
    for (const d of ds) {
      if (found.has(d.name)) continue;
      const pure = d.body.split("\n").filter((l) => l.trim()).length <= PURE_WRAPPER_LINES;
      if (pure && [...found].some(([n, h]) => h !== d.file && countCalls(d.body, n) > 0))
        (found.set(d.name, d.file), (grew = true));
    }
  }
  return found;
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
  const helperHome = writerHelperMap(all);
  /** Write sites: direct ledger writes plus calls to a writer helper declared in another file. */
  const sites = (f: { rel: string; src: string }) =>
    directWrites(f.src) +
    [...helperHome]
      .filter(([, home]) => home !== f.rel)
      .reduce((n, [name]) => n + countCalls(f.src, name), 0);
  const audited = (f: { rel: string; src: string }) =>
    (!NON_LEDGER_AUDIT.some((p) => f.rel.startsWith(p)) && hasAuditCall(stripComments(f.src))) ||
    wrapperNames.some((n) => countCalls(f.src, n) > 0);
  const writers = all.filter((f) => sites(f) > 0);

  it("discovery sees the known audited writers, wrappers and the shared stock writer", () => {
    expect(wrapperNames.length).toBeGreaterThan(10);
    const names = writers.map((w) => w.rel);
    expect(names).toEqual(
      expect.arrayContaining([
        "src/vendor-bills/vendor-bills.service.ts",
        "src/credit-notes/credit-notes.service.ts",
        "src/invoices/payment-void-tx.ts",
        "src/inventory/inventory.service.ts",
        "src/inventory/stock-movements.ts",
        "src/orders/order-stock.ts",
        "src/returns/returns.service.ts",
      ]),
    );
    expect(helperHome.get("applyStockMovements")).toBe("src/inventory/stock-movements.ts");
    expect(wrapperNames).not.toContain("roundMoneyOrNull");
    expect(wrapperNames).not.toContain("lockCheckBounceInTx");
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

  it("each listed file's write-site count matches its pin (a new write needs the count raised)", () => {
    const actual = Object.fromEntries(
      writers.filter((w) => w.rel in LISTED).map((w) => [w.rel, sites(w)]),
    );
    const pinned = Object.fromEntries(Object.entries(LISTED).map(([p, [n]]) => [p, n]));
    expect(actual).toEqual(pinned);
  });

  it("probe: the scanner sees each write shape, skips comments, and finds wrappers (L-377)", () => {
    const shapes = [
      `await tx.payment.update({ where: { id } });`,
      `await this.prisma.billPayment.createMany({ data });`,
      `await tx.stockMovement\n  .create({ data });`,
      `await tx.stockMovement.createManyAndReturn({ data });`,
      `await tx.creditNote.updateManyAndReturn({ data });`,
      `// await tx.payment.update({ where: { id } });`,
      `await tx.invoice.update({ where: { id } });`,
    ];
    expect(shapes.map(directWrites)).toEqual([1, 1, 1, 1, 1, 0, 0]);
    const probe = wrapperMap([
      {
        rel: "a.ts",
        src: `const write = (tx) => writeAuditEvent(tx, e);\nexport function auditIt(tx) {\n  return write(tx);\n}\nexport const plain = 1;`,
      },
      {
        rel: "b.ts",
        src: `export const auditTwo = (tx) =>\n  auditIt(tx);\n// export const ghost = () => writeAuditEvent(x);`,
      },
      {
        // a class/interface body after a const must not be glued onto it, and a declaration is not a call
        rel: "c.ts",
        src: `export const roundIt = (n) => n;\nexport class Writer {\n  go(tx) { return auditIt(tx); }\n}\nexport const lockIt = (tx) => tx;\nexport interface Deps {\n  auditTwo(tx): void;\n}\nexport const decl = (tx) => tx;\nexport class K {\n  auditIt(tx) {\n    return 1;\n  }\n}`,
      },
    ]);
    expect([...probe.keys()].sort()).toEqual(["auditIt", "auditTwo"]);
    const helpers = writerHelperMap([
      {
        rel: "h.ts",
        src: `export async function put(tx) {\n  await tx.stockMovement.createManyAndReturn({ data });\n}`,
      },
      {
        rel: "i.ts",
        src: `export async function real(tx) {\n${"  const a = 1;\n".repeat(7)}  await put(tx);\n}`,
      },
    ]);
    expect([...helpers.keys()]).toEqual(["put"]); // a real caller is one hop out, not a helper
    const viaWrapper = writerHelperMap([
      {
        rel: "h.ts",
        src: `export async function put(tx) {\n  await tx.stockMovement.createManyAndReturn({ data });\n}`,
      },
      { rel: "i.ts", src: `export const viaPut = (tx) => put(tx);\nexport const other = () => 1;` },
    ]);
    expect([...viaWrapper.keys()].sort()).toEqual(["put", "viaPut"]);
    expect(directWrites(`await deleteMoneyRecordCas(tx.payment, { id });`)).toBe(1);
    expect(directWrites(`await foo(tx.invoice, { id });`)).toBe(0);
  });
});
