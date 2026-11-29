import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import { IMPORT_HISTORY_MODELS } from "../import-history-models";

/**
 * SA-1338 guard 1 (W-1437 A3): every WRITER of the six guarded history-import tables runs inside
 * `prisma.tenantTransaction`, never a bare `$transaction` and never a `forTenant()` write. The transaction sets the
 * session tenant the database guard checks (42501 otherwise), so a writer outside it is a write the guard refuses at
 * runtime; this pin makes that a red build instead. Read with the TypeScript compiler API, never a regex over text (L-205).
 *
 * A write is `<root>.<model>.<create|createMany|update|updateMany|upsert|delete|deleteMany>(...)` on one of the six
 * delegates. It passes when its root is a parameter named `tx` of an enclosing function (the callback of
 * `tenantTransaction`, or a helper that is handed that `tx`). A write reached through anything else fails, and so does
 * any `$transaction(` in the area.
 */
const ROOT = path.resolve(__dirname, "..");
const WRITES = new Set([
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
]);
const DELEGATES = new Set(IMPORT_HISTORY_MODELS.map((m) => m[0]!.toLowerCase() + m.slice(1)));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "testing") out.push(...sourceFiles(p));
    } else if (e.name.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

export interface Found {
  file: string;
  text: string;
  ok: boolean;
}

export function writesIn(
  file: string,
  text: string,
): { writes: Found[]; bareTransactions: number } {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const writes: Found[] = [];
  let bareTransactions = 0;
  const hasTxParam = (n: ts.Node): boolean => {
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if (
        ts.isArrowFunction(p) ||
        ts.isFunctionExpression(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isFunctionDeclaration(p)
      ) {
        if (p.parameters.some((q) => ts.isIdentifier(q.name) && q.name.text === "tx")) return true;
      }
    }
    return false;
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const target = node.expression.expression;
      if (method === "$transaction") bareTransactions += 1;
      if (
        WRITES.has(method) &&
        ts.isPropertyAccessExpression(target) &&
        DELEGATES.has(target.name.text)
      ) {
        const root = target.expression;
        const ok = ts.isIdentifier(root) && root.text === "tx" && hasTxParam(node);
        writes.push({ file: path.relative(ROOT, file), text: node.getText(sf).slice(0, 80), ok });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { writes, bareTransactions };
}

describe("SA-1338 guard 1: every writer of the six guarded tables is inside tenantTransaction", () => {
  const files = sourceFiles(ROOT);

  it("finds the writers (the pin is not vacuous)", () => {
    const all = files.flatMap((f) => writesIn(f, fs.readFileSync(f, "utf8")).writes);
    expect(all.length).toBeGreaterThanOrEqual(15);
    expect(new Set(all.map((w) => w.file)).size).toBeGreaterThanOrEqual(3);
  });

  it("no writer reaches a guarded table except through the tenantTransaction's tx", () => {
    const bad = files.flatMap((f) =>
      writesIn(f, fs.readFileSync(f, "utf8")).writes.filter((w) => !w.ok),
    );
    expect(bad).toEqual([]);
  });

  it("no bare $transaction in the history-import area", () => {
    const bare = files
      .map((f) => [
        path.relative(ROOT, f),
        writesIn(f, fs.readFileSync(f, "utf8")).bareTransactions,
      ])
      .filter(([, n]) => (n as number) > 0);
    expect(bare).toEqual([]);
  });

  it("the detector itself: a forTenant write and a bare $transaction are both caught", () => {
    const src = `
      class X {
        a() { return this.prisma.forTenant().legacySalesDocument.create({}); }
        b() { return this.prisma.$transaction(async (t: any) => t.legacyImportIssue.deleteMany({})); }
        c() { return this.prisma.tenantTransaction(async (tx: any) => tx.legacySalesLine.createMany({})); }
      }`;
    const r = writesIn("x.ts", src);
    expect(r.writes.map((w) => w.ok)).toEqual([false, false, true]);
    expect(r.bareTransactions).toBe(1);
  });
});
