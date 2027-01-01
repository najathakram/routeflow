import * as fs from "fs";
import * as path from "path";

/**
 * W-1909 PR-3 census: the DRAFT-return write is ONE helper, `returnToDraftInTx` (invoice-draft-return.ts), called only
 * by Revert to draft and by the one-step customer move. The helper takes no lock, opens no transaction and syncs no
 * commission; the move runs it after the one row lock and its refusal, before its own writes, and syncs once.
 */
const SRC = path.join(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
    return p.endsWith(".ts") && !p.endsWith(".spec.ts") ? [p] : [];
  });

const helperBody = (text: string): string => {
  const at = text.indexOf("export async function returnToDraftInTx(");
  const next = text.indexOf("export async function", at + 10);
  return text.slice(at, next < 0 ? undefined : next);
};

describe("returnToDraftInTx census (W-1909 PR-3)", () => {
  const draftReturn = strip(read("invoices/invoice-draft-return.ts"));
  const move = strip(read("invoices/invoice-customer-move.ts"));

  it("is defined once, and called only by the revert flow and the move's writeMove", () => {
    const files = walk(SRC);
    const defs = files.filter((f) =>
      /function returnToDraftInTx\(/.test(strip(fs.readFileSync(f, "utf8"))),
    );
    expect(defs.map((f) => path.relative(SRC, f).replace(/\\/g, "/"))).toEqual([
      "invoices/invoice-draft-return.ts",
    ]);
    const callers = files.flatMap((f) => {
      const t = strip(fs.readFileSync(f, "utf8"));
      return [...t.matchAll(/(?<!function )\breturnToDraftInTx\(/g)].map(() =>
        path.relative(SRC, f).replace(/\\/g, "/"),
      );
    });
    expect(callers.sort()).toEqual([
      "invoices/invoice-customer-move.ts",
      "invoices/invoice-draft-return.ts",
    ]);
    const revert = draftReturn.slice(
      draftReturn.indexOf("export async function revertInvoiceToDraftFlow("),
    );
    expect(revert.slice(0, revert.indexOf("export async function reopenInvoiceFlow("))).toMatch(
      /returnToDraftInTx\(tx, id, deps\.actor\)/,
    );
  });

  it("its body takes no lock, opens no transaction and syncs no commission", () => {
    const body = helperBody(draftReturn);
    expect(body.length).toBeGreaterThan(100);
    for (const banned of [
      "lockInvoiceRow(",
      "FOR UPDATE",
      "tenantTransaction(",
      "syncInvoiceCommissionSafe(",
    ])
      expect(body).not.toContain(banned);
  });

  it("writeMove: lock, then the locked refusal, then the helper, then the writes, one sync, then the audit row", () => {
    const w = move.slice(
      move.indexOf("private async writeMove("),
      move.indexOf("private async restampMsrp("),
    );
    // W-3910: the refusal runs over every invoice of the sale.
    const judge = move.slice(move.indexOf("function judgeMovingSale("));
    expect(judge.slice(0, judge.indexOf("\n}"))).toContain("customerMoveRefusal(facts)");
    const at = [
      "lockInvoiceRow(",
      "judgeMovingSale(sale);",
      "returnToDraftInTx(",
      "tx.invoice.update(",
      "syncInvoiceCommissionSafe(",
      "writeAuditEvent(",
    ].map((n) => w.indexOf(n));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(w.match(/syncInvoiceCommissionSafe\(/g)).toHaveLength(1);
    expect(w.match(/lockInvoiceRow\(/g)).toHaveLength(1);
  });
});
