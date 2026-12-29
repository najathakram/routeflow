import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

/**
 * W-3531: a user query that names both OPERATOR and TENANT_ADMIN reaches "all staff" (a mail, a push, a picker). Each one
 * spreads `NOT_LIMITED_STAFF`, or is listed here with the reason it must not.
 */
const EXCEPTIONS: Record<string, string> = {
  "auth/apple-oauth.service.ts": "sign-in lookup: the person must be able to sign in",
  "auth/google-oauth.service.ts": "sign-in lookup: the person must be able to sign in",
  "billing/meter.service.ts": "seat count: the person is a paid seat",
  "invoices/invoice-staff-copy.ts": "one person's own copy of a mail they sent, never all staff",
};
const SRC = path.resolve(__dirname, "../..");

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "testing" ? [] : sources(p);
    return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Every object literal with `role: { in: <a list with both roles> }`, and whether it spreads the shared condition. */
function staffQueries(): { file: string; line: number; guarded: boolean }[] {
  const out: { file: string; line: number; guarded: boolean }[] = [];
  for (const full of sources(SRC)) {
    const text = fs.readFileSync(full, "utf8");
    if (!/role:\s*\{\s*in:/.test(text)) continue;
    const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
    // a list held in a constant of the same file counts as its text
    const constants = new Map<string, string>();
    const visit = (n: ts.Node, on: (n: ts.Node) => void): void => {
      on(n);
      n.forEachChild((c) => visit(c, on));
    };
    visit(sf, (n) => {
      if (ts.isVariableDeclaration(n) && n.initializer)
        constants.set(n.name.getText(), n.initializer.getText());
    });
    visit(sf, (n) => {
      if (!ts.isPropertyAssignment(n) || n.name.getText() !== "role") return;
      if (!ts.isObjectLiteralExpression(n.initializer)) return;
      const list = n.initializer.properties.find((p) => p.name?.getText() === "in");
      if (!list) return;
      const roles = list.getText().replace(/\b[A-Z_]{3,}\b/g, (w) => constants.get(w) ?? w);
      if (!/\bOPERATOR\b/.test(roles) || !/\bTENANT_ADMIN\b/.test(roles)) return;
      out.push({
        file: path.relative(SRC, full).split(path.sep).join("/"),
        line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
        guarded: (n.parent as ts.ObjectLiteralExpression).properties.some(
          (p) => ts.isSpreadAssignment(p) && p.expression.getText() === "NOT_LIMITED_STAFF",
        ),
      });
    });
  }
  return out;
}

describe("W-3531: all-staff queries leave out a person with a ready-made access", () => {
  const queries = staffQueries();

  it("finds the queries (13 recipients and the listed exceptions)", () => {
    expect(queries.filter((q) => !(q.file in EXCEPTIONS)).length).toBeGreaterThanOrEqual(13);
    expect(Object.keys(EXCEPTIONS).filter((f) => !queries.some((q) => q.file === f))).toEqual([]);
  });

  it("each one spreads NOT_LIMITED_STAFF or is a listed exception", () => {
    expect(
      queries
        .filter((q) => !q.guarded && !(q.file in EXCEPTIONS))
        .map((q) => `${q.file}:${q.line}`),
    ).toEqual([]);
  });
});
