import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

/**
 * #2175 (SA-487 (5)): no realtime emit is made LEXICALLY inside a transaction callback in
 * invoices.service.ts or credit-notes.service.ts. A `gateway.emit*` call inside the function
 * handed to `tenantTransaction` / `$transaction` / `withAfterCommit` would reach clients before the
 * commit (and survive a rollback). Inside a tx the only allowed form is the queued
 * `after.defer(this.gateway).emit*`, flushed by withAfterCommit after the commit
 * (common/after-commit.ts). Credit notes already emit outside the tx (B343); this pins that.
 */
const SRC = path.resolve(__dirname, "..");
// withPaymentEditRef (row 752, payment-edit-ref.ts) opens updatePayment's withAfterCommit under the payment-ref lock;
// runCheckStatusTx (W-1473 C3, check-bounce.ts) opens setCheckStatus's withAfterCommit under the check's customer lock
const TX_OPENERS =
  /(^|\.)(tenantTransaction|\$transaction|withAfterCommit|withPaymentEditRef|runCheckStatusTx)$/;
const DIRECT_EMIT = /(^|\.)gateway\.emit\w+$/;

/** The folders a payments body may live in: invoices/ today, payments/ once C1b moves it (db-path-gate.spec GUARDED). */
const GUARDED = ["invoices", "payments"];

/** Every non-spec .ts file under the guarded folders, as "<folder>/<rel>" with "/" separators. */
function invoicesSources(dirs = GUARDED.map((d) => path.join(SRC, d))): string[] {
  const out: string[] = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue; // payments/ does not exist until C1b
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...invoicesSources([p]));
      else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name))
        out.push(path.relative(SRC, p).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

// Hygiene C1a: every invoices and payments source file, not a hand list, so a moved body stays scanned.
const SCAN_LIST = [...invoicesSources(), "credit-notes/credit-notes.service.ts"];

/** Matches of `re` summed over every guarded source file (a body may move between them; the total may not drop). */
function invoicesTotal(re: RegExp): number {
  return invoicesSources().reduce(
    (n, rel) => n + (fs.readFileSync(path.join(SRC, rel), "utf8").match(re)?.length ?? 0),
    0,
  );
}

/** Every direct `gateway.emit*` call that sits inside a tx-opener's function argument. */
function emitsInsideTx(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (node: ts.Node, inTx: boolean): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf);
      if (inTx && DIRECT_EMIT.test(callee)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hits.push(`${fileName}:${line + 1} ${callee}`);
      }
      if (TX_OPENERS.test(callee)) {
        visit(node.expression, inTx);
        for (const arg of node.arguments)
          visit(arg, inTx || ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, inTx));
  };
  visit(sf, false);
  return hits;
}

describe("#2175 tripwire: no gateway.emit* inside a transaction callback", () => {
  it("controls: the scanner flags an in-tx emit and passes the queued and post-commit forms", () => {
    const flagged = [
      "this.prisma.tenantTransaction(async (tx) => { this.gateway.emitInvoiceUpdated(t, p); });",
      "this.prisma.$transaction(async (tx) => { if (x) { this.gateway.emitCreditNoteVoided(t, p); } });",
      "withAfterCommit(this.prisma, async (tx, after) => { this.gateway.emitInvoiceUpdated(t, p); });",
      "this.prisma.tenantTransaction(function (tx) { return this.gateway.emitX(); });",
    ];
    for (const src of flagged) expect(emitsInsideTx("control.ts", src)).toHaveLength(1);
    const clean = [
      "withAfterCommit(this.prisma, async (tx, after) => { after.defer(this.gateway).emitInvoiceUpdated(t, p); });",
      "const r = await this.prisma.tenantTransaction(async (tx) => r0); this.gateway.emitInvoiceUpdated(t, p);",
      "this.gateway.emitCreditNoteCreated(t, p);",
    ];
    for (const src of clean) expect(emitsInsideTx("control.ts", src)).toEqual([]);
  });

  it.each(SCAN_LIST)("%s has no direct emit inside a transaction callback", (rel) => {
    expect(emitsInsideTx(rel, fs.readFileSync(path.join(SRC, rel), "utf8"))).toEqual([]);
  });

  it("the scan list is every invoices file with withAfterCommit(", () => {
    const opensAfterCommit = invoicesSources().filter((rel) =>
      /withAfterCommit\(/.test(fs.readFileSync(path.join(SRC, rel), "utf8")),
    );
    expect(opensAfterCommit.length).toBeGreaterThanOrEqual(2);
    expect(opensAfterCommit.filter((rel) => !SCAN_LIST.includes(rel))).toEqual([]);
  });

  it("never passes vacuously: the queued sites exist, and credit notes still emit (after the tx)", () => {
    const cn = fs.readFileSync(path.join(SRC, "credit-notes/credit-notes.service.ts"), "utf8");
    // Totals over every invoices file, `this.` and `deps.` receivers alike (hygiene C1a): a body moved out of
    // invoices.service.ts by the SA-065 recipe keeps its count. A total may never drop.
    // recordPayment, updatePayment, deleteInvoice, setCheckStatus x2, recordDeliveryPaymentInTx (6, in invoices.service.ts
    // today) + voidPaymentInTx (1, payment-void-tx.ts, SA-762r, queued on the caller's after; deletePayment emits through
    // it since W-1503 H-3)
    const deferRe = /after\.defer\((?:this|deps)\.gateway\)\.emitInvoiceUpdated\(/g;
    // + billNsfFeeInvoiceInTx (W-1903, nsf-fee-invoice.ts: the bounce's fee invoice, queued on the caller's after)
    expect(invoicesTotal(deferRe)).toBe(8);
    // + voidPayment's wrapper (lock, window check, then voidPaymentInTx on the same `after`)
    // (W-1899: voidPayment and deletePayment now share ONE opener, runStaffVoid, so 4 became 3; its call spans
    // several lines, so the pattern allows whitespace)
    expect(
      invoicesTotal(/withAfterCommit\(\s*(?:this|deps)\.prisma,\s*async \(tx, after\) =>/g),
    ).toBe(3);
    // + setCheckStatus (W-1473 C3): its transaction is opened by runCheckStatusTx, a TX_OPENER above
    expect(
      invoicesTotal(
        /runCheckStatusTx\((?:this|deps)\.prisma, args, async \(tx, after, bounce\) =>/g,
      ),
    ).toBe(1);
    const bounceOpener =
      "checkBounce.runCheckStatusTx(p, a, async (tx, after, bounce) => { this.gateway.emitInvoiceUpdated(t, p); });";
    expect(emitsInsideTx("control.ts", bounceOpener)).toHaveLength(1);
    // + updatePayment (row 752): its transaction is opened by withPaymentEditRef, a TX_OPENER above
    expect(
      invoicesTotal(
        /withPaymentEditRef\((?:this|deps)\.prisma, ids, dto, opts, async \(tx, after, edit\) =>/g,
      ),
    ).toBe(1);
    // the receiver-agnostic patterns count the moved form (`deps.`) too
    expect("after.defer(deps.gateway).emitInvoiceUpdated(".match(deferRe)).toHaveLength(1);
    const editOpener =
      "withPaymentEditRef(p, i, d, o, async (tx, after, edit) => { this.gateway.emitInvoiceUpdated(t, p); });";
    expect(emitsInsideTx("control.ts", editOpener)).toHaveLength(1);
    expect(cn.match(/this\.gateway\.emitCreditNote\w+\(/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
