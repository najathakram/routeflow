/**
 * W-1900 (panel decision 2026-12-11, "one row-edit writer"): every caller of the two row-edit doors of
 * `invoices/payment-row-writer.ts` (`editPaymentRowInTx`, `lowerPaymentAmountInTx`) is classified here, by file#function and
 * door. The doors share ONE `invoicePayment.update`, so a new caller is a new way to change a payment's amount: it fails
 * this pin until a person reads it and adds it. The detector reads the TypeScript AST: a bare call, an aliased import, a
 * namespace call and a re-export all count; a comment or a string never does. It has a self-test and an empty scan fails.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC = path.resolve(__dirname, "..");
const DOORS = ["editPaymentRowInTx", "lowerPaymentAmountInTx"] as const;
const WRITER_MODULE = /payment-row-writer(?:\.ts)?$/;

/** The classified callers: id = file#function, with the door and the number of calls. */
export const ROW_EDIT_CALLERS: readonly {
  id: string;
  door: string;
  calls: number;
  klass: string;
}[] = [
  {
    id: "invoices/invoice-payments.ts#updatePayment",
    door: "editPaymentRowInTx",
    calls: 1,
    klass:
      "the staff edit: every guard (till lock, VOID refusals, capacity, kept-credit lock) runs before the call",
  },
  {
    id: "invoices/excess-to-credit.ts#moveInvoiceExcessToCreditInTx",
    door: "lowerPaymentAmountInTx",
    calls: 1,
    klass:
      "the order cut: each PAID row the cut needs is lowered, what it gave up kept as its own sourced advance, same transaction",
  },
  {
    id: "returns/cash-on-older-invoice.ts#payFromOlderInvoiceInTx",
    door: "lowerPaymentAmountInTx",
    calls: 1,
    klass:
      "W-3361: the older invoice pays the one that bills paid-out credit: each PAID row that gives is lowered, the part kept as its own sourced advance, same transaction",
  },
];

const fnOf = (node: ts.Node): string => {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name)
      return p.name.getText();
    if (
      ts.isVariableDeclaration(p) &&
      ts.isIdentifier(p.name) &&
      p.initializer &&
      (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))
    )
      return p.name.text;
  }
  return "(top level)";
};

/** Every call of a door in `text` as `{ fn, door }`, following import aliases and namespace imports. */
export function doorCalls(text: string): Array<{ fn: string; door: string }> {
  const sf = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const local = new Map<string, string>(); // local name -> door
  const spaces = new Set<string>(); // `import * as w`
  const out: Array<{ fn: string; door: string }> = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!WRITER_MODULE.test(st.moduleSpecifier.text)) continue;
    const nb = st.importClause?.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) spaces.add(nb.name.text);
    if (nb && ts.isNamedImports(nb))
      for (const el of nb.elements) {
        const door = (el.propertyName ?? el.name).text;
        if ((DOORS as readonly string[]).includes(door)) local.set(el.name.text, door);
      }
  }
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      if (ts.isIdentifier(e) && local.has(e.text))
        out.push({ fn: fnOf(n), door: local.get(e.text)! });
      else if (
        ts.isPropertyAccessExpression(e) &&
        ts.isIdentifier(e.expression) &&
        spaces.has(e.expression.text) &&
        (DOORS as readonly string[]).includes(e.name.text)
      )
        out.push({ fn: fnOf(n), door: e.name.text });
    }
    if (
      ts.isExportDeclaration(n) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      WRITER_MODULE.test(n.moduleSpecifier.text)
    )
      out.push({ fn: "(re-export)", door: "re-export" });
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("W-1900: every caller of the row-edit doors has a class", () => {
  it("the detector flags a bare call and an aliased import", () => {
    const planted = [
      'import { editPaymentRowInTx, lowerPaymentAmountInTx as quiet } from "./payment-row-writer";',
      "export async function sneak(tx: any) { await editPaymentRowInTx(tx, null, {}, row, {}); }",
      "export const alias = async (tx: any) => { await quiet(tx, null, actor, row, 1); };",
      "export async function harmless() { /* editPaymentRowInTx(x) */ const s = 'quiet(x)'; return s; }",
    ].join("\n");
    expect(doorCalls(planted).map((c) => c.fn)).toEqual(["sneak", "alias"]);
    const ns =
      'import * as w from "../invoices/payment-row-writer";\nfunction viaNs(tx: any) { return w.lowerPaymentAmountInTx(tx); }';
    expect(doorCalls(ns)).toEqual([{ fn: "viaNs", door: "lowerPaymentAmountInTx" }]);
  });

  it("every caller of the row-edit doors has a class", () => {
    const found = new Map<string, number>();
    for (const f of walk(SRC)) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (rel === "invoices/payment-row-writer.ts") continue;
      for (const c of doorCalls(fs.readFileSync(f, "utf8"))) {
        const id = `${rel}#${c.fn}|${c.door}`;
        found.set(id, (found.get(id) ?? 0) + 1);
      }
    }
    expect(found.size).toBeGreaterThan(0); // an empty scan must not report green
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(ROW_EDIT_CALLERS.map((c) => [`${c.id}|${c.door}`, c.calls]).sort()),
    );
  });

  it("the writer module exports no third door onto its one update", () => {
    const text = fs.readFileSync(path.join(SRC, "invoices/payment-row-writer.ts"), "utf8");
    const sf = ts.createSourceFile("w.ts", text, ts.ScriptTarget.Latest, true);
    const writers: string[] = [];
    for (const st of sf.statements)
      if (
        ts.isFunctionDeclaration(st) &&
        st.name &&
        st.body &&
        /\bwriteRowInTx\s*\(/.test(st.body.getText())
      )
        writers.push(
          `${st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? "export " : ""}${st.name.text}`,
        );
    expect(writers.sort()).toEqual(["export editPaymentRowInTx", "export lowerPaymentAmountInTx"]);
  });
});
