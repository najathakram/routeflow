import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

/**
 * W-1485 / SA-1308 PR-1 (T9, R1, R3): `Invoice.lineGrouping` is frozen at create. This is the structural pin for both halves
 * (the AST sibling of invoice-position-writers.inventory.spec.ts):
 *
 *  (a) every `<x>.invoice.create({ data: { ... } })` data literal carries a `lineGrouping` property whose value is
 *      `seedLineGrouping(...)` (called directly, through the `grouping.` namespace, or through a local the same file
 *      declares from such a call) or the literal `null` (the historical import only). A new create site that forgets the
 *      property goes red here, so a new invoice can never be born with an unset mode by accident;
 *  (b) no OTHER code writes the property: an `update` / `updateMany` / `upsert` data object, an assignment, or a property
 *      in any other literal. A grouping mode never changes after create (a restatement, PATCH, reorder or follow-the-order
 *      path that wrote it would re-section an invoice already sent).
 *
 * The analyser is pure (`analyse(sources)`), so the mutation proofs at the bottom run it on edited copies of the real
 * sources: delete one create site's line, or add a write elsewhere, and the findings are non-empty.
 */
const SRC = path.resolve(__dirname, "..");
const PROP = "lineGrouping";
/** Invoice writers that create rows without one inline `data` literal: never allowed, so the seed cannot be bypassed. */
const NO_SEED_POINT = new Set(["createMany", "createManyAndReturn", "upsert"]);
/** Create sites per file, by how the value is produced. The total is the number of `invoice.create` sites in the API. */
const EXPECTED: Record<string, { seeded: number; nulled: number }> = {
  "invoices/invoices.service.ts": { seeded: 4, nulled: 0 }, // create, split / delivery bill, partial bill, duplicate
  "estimates/estimates.service.ts": { seeded: 1, nulled: 0 }, // estimate convert
  "import/import.service.ts": { seeded: 0, nulled: 1 }, // a historical document is never grouped
  "invoices/nsf-fee-invoice.ts": { seeded: 0, nulled: 1 }, // W-1903: a fee invoice has only fee lines, so it is never grouped
  "invoices/paid-back-goods.ts": { seeded: 1, nulled: 0 }, // W-3415: goods added to an invoice that bills paid-out credit
  "legacy-import/post/opening-poster.ts": { seeded: 0, nulled: 1 }, // IF-3c: a posted opening balance is never grouped
};

interface Findings {
  /** `file: seeded|null` for every create site that carries the property correctly. */
  ok: string[];
  /** Human-readable problems: a create without the property, a bad value, or a write that is not a create literal. */
  problems: string[];
}

const unwrap = (e: ts.Expression): ts.Expression => {
  let x = e;
  while (ts.isAwaitExpression(x) || ts.isParenthesizedExpression(x) || ts.isAsExpression(x)) {
    x = x.expression;
  }
  return x;
};
const isSeedCall = (e: ts.Expression): boolean => {
  const x = unwrap(e);
  if (!ts.isCallExpression(x)) return false;
  const callee = x.expression;
  return (
    (ts.isIdentifier(callee) && callee.text === "seedLineGrouping") ||
    (ts.isPropertyAccessExpression(callee) && callee.name.text === "seedLineGrouping")
  );
};
const propName = (n: ts.PropertyName): string | undefined =>
  ts.isIdentifier(n) || ts.isStringLiteral(n) ? n.text : undefined;
const findProp = (lit: ts.ObjectLiteralExpression, name: string) =>
  lit.properties.find(
    (p): p is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
      propName(p.name) === name,
  );

export function analyse(sources: Record<string, string>): Findings {
  const out: Findings = { ok: [], problems: [] };
  for (const [file, text] of Object.entries(sources)) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    // locals this file declares from a seed call: `const seededGrouping = await grouping.seedLineGrouping(...)`
    const seededLocals = new Set<string>();
    const visitDecl = (n: ts.Node) => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        isSeedCall(n.initializer)
      ) {
        seededLocals.add(n.name.text);
      }
      ts.forEachChild(n, visitDecl);
    };
    visitDecl(sf);

    const blessed = new Set<ts.Node>(); // the property nodes of verified create literals
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === "invoice"
      ) {
        const method = n.expression.name.text;
        const arg = n.arguments[0];
        if (method === "create") {
          const dataProp =
            arg && ts.isObjectLiteralExpression(arg) ? findProp(arg, "data") : undefined;
          const data =
            dataProp && ts.isPropertyAssignment(dataProp)
              ? unwrap(dataProp.initializer)
              : undefined;
          if (!data || !ts.isObjectLiteralExpression(data)) {
            out.problems.push(`${file}:${line(n)} invoice.create without an inline data literal`);
          } else {
            const p = findProp(data, PROP);
            if (!p) {
              out.problems.push(`${file}:${line(n)} invoice.create data has no ${PROP} property`);
            } else if (ts.isShorthandPropertyAssignment(p)) {
              if (seededLocals.has(p.name.text)) {
                blessed.add(p);
                out.ok.push(`${file}: seeded`);
              } else {
                out.problems.push(`${file}:${line(p)} shorthand ${PROP} is not a seeded local`);
              }
            } else {
              const v = unwrap(p.initializer);
              if (isSeedCall(v) || (ts.isIdentifier(v) && seededLocals.has(v.text))) {
                blessed.add(p);
                out.ok.push(`${file}: seeded`);
              } else if (v.kind === ts.SyntaxKind.NullKeyword) {
                blessed.add(p);
                out.ok.push(`${file}: null`);
              } else {
                out.problems.push(
                  `${file}:${line(p)} ${PROP} must be seedLineGrouping(...) or null, found: ${v.getText(sf)}`,
                );
              }
            }
          }
        } else if (NO_SEED_POINT.has(method)) {
          // a bulk or upsert write has no single data literal to seed: not allowed at all, with or without the property
          out.problems.push(`${file}:${line(n)} invoice.${method}: not allowed (no seed point)`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);

    // (b) every other write of the property, anywhere
    const visitWrites = (n: ts.Node) => {
      if (
        (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
        propName(n.name) === PROP &&
        !blessed.has(n)
      ) {
        out.problems.push(
          `${file}:${line(n)} ${PROP} written outside an invoice.create data literal`,
        );
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(n.left) &&
        n.left.name.text === PROP
      ) {
        out.problems.push(`${file}:${line(n)} ${PROP} assigned`);
      }
      if (
        ts.isElementAccessExpression(n) &&
        ts.isStringLiteral(n.argumentExpression) &&
        n.argumentExpression.text === PROP &&
        ts.isBinaryExpression(n.parent) &&
        n.parent.left === n
      ) {
        out.problems.push(`${file}:${line(n)} ${PROP} assigned by index`);
      }
      ts.forEachChild(n, visitWrites);
    };
    visitWrites(sf);
  }
  return out;
}

/** The cheap pre-filter: only files that could write an invoice row or touch the property are parsed. */
const CANDIDATE = /\.invoice\.(create|createMany|createManyAndReturn|upsert)\b|lineGrouping/;
const isCode = (name: string) => /\.ts$/.test(name) && !/\.(spec|test|d)\.ts$/.test(name);
const realSources = (): Record<string, string> => {
  const files: Record<string, string> = {};
  const walk = (dir: string) =>
    fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory())
        return e.name === "testing" || e.name === "node_modules" ? undefined : walk(p);
      if (isCode(e.name)) {
        const text = fs.readFileSync(p, "utf8");
        // cheap pre-filter: only files that could create an invoice or touch the property
        if (/\.invoice\.create|lineGrouping/.test(text)) {
          files[path.relative(SRC, p).split(path.sep).join("/")] = text;
        }
      }
    });
  walk(SRC);
  return files;
};

describe("Invoice.lineGrouping is written only at create, from the seed (W-1485 T9)", () => {
  const real = realSources();
  const found = analyse(real);

  it("(a)+(b) the real tree has no problem", () => {
    expect(found.problems).toEqual([]);
  });

  it("every invoice.create site is accounted for: 6 seeded, 3 null (the historical import)", () => {
    const tally: Record<string, { seeded: number; nulled: number }> = {};
    for (const entry of found.ok) {
      const [file, kind] = entry.split(": ");
      tally[file] ??= { seeded: 0, nulled: 0 };
      if (kind === "seeded") tally[file].seeded++;
      else tally[file].nulled++;
    }
    expect(tally).toEqual(EXPECTED);
  });

  describe("proven teeth: the analyser goes red on each wrong shape", () => {
    const svc = "invoices/invoices.service.ts";
    const line = "            lineGrouping: seededGrouping,\n";
    const mutate = (file: string, edit: (s: string) => string) => {
      const next = edit(real[file]);
      expect(next).not.toBe(real[file]); // the mutation really changed the source
      return analyse({ ...real, [file]: next });
    };

    it("a create site with its lineGrouping line deleted", () => {
      const r = mutate(svc, (s) => s.replace(line, ""));
      expect(r.problems.join("\n")).toMatch(/invoice\.create data has no lineGrouping property/);
    });

    it("a create site whose value is not the seed (a literal 'category')", () => {
      const r = mutate(svc, (s) => s.replace(line, '            lineGrouping: "category",\n'));
      expect(r.problems.join("\n")).toMatch(/must be seedLineGrouping\(\.\.\.\) or null/);
    });

    it("a create site that copies a stored mode (the source invoice's)", () => {
      const r = mutate(svc, (s) =>
        s.replace(line, "            lineGrouping: inv.lineGrouping,\n"),
      );
      expect(r.problems.join("\n")).toMatch(/must be seedLineGrouping/);
    });

    it("an update that writes the mode", () => {
      const r = analyse({
        ...real,
        "invoices/x.ts": `async function f(tx: any) { await tx.invoice.update({ where: { id: "a" }, data: { lineGrouping: null } }); }`,
      });
      expect(r.problems.join("\n")).toMatch(/written outside an invoice\.create data literal/);
    });

    it("an assignment and an indexed assignment of the mode", () => {
      const r = analyse({
        ...real,
        "invoices/y.ts": `function f(inv: any) { inv.lineGrouping = "category"; inv["lineGrouping"] = null; }`,
      });
      expect(r.problems.filter((p) => /assigned/.test(p))).toHaveLength(2);
    });

    it("a brand-new invoice.create with no lineGrouping, and a createMany", () => {
      const r = analyse({
        ...real,
        "invoices/z.ts": `async function f(tx: any) { await tx.invoice.create({ data: { total: 1 } }); await tx.invoice.createMany({ data: [] }); }`,
      });
      expect(r.problems.join("\n")).toMatch(/has no lineGrouping property/);
      expect(r.problems.join("\n")).toMatch(/createMany: not allowed/);
    });

    it.each(["upsert", "createMany", "createManyAndReturn"])(
      "invoice.%s is refused, with or without lineGrouping, even in a file that has no create",
      (method) => {
        for (const data of ["{ total: 1 }", '{ lineGrouping: "category" }']) {
          const r = analyse({
            "invoices/only.ts": `async function f(tx: any) { await tx.invoice.${method}({ data: ${data} }); }`,
          });
          expect(r.problems.join(" | ")).toContain(`invoice.${method}: not allowed`);
        }
      },
    );

    it("a file whose only invoice write is an upsert is still scanned (the pre-filter)", () => {
      const text =
        "async function f(tx: any) { await tx.invoice.upsert({ where: {}, create: {}, update: {} }); }";
      expect(CANDIDATE.test(text)).toBe(true);
    });

    it("a seeded local the file never declares from a seed call", () => {
      const r = analyse({
        ...real,
        "invoices/w.ts": `async function f(tx: any, lineGrouping: any) { await tx.invoice.create({ data: { lineGrouping } }); }`,
      });
      expect(r.problems.join("\n")).toMatch(/shorthand lineGrouping is not a seeded local/);
    });

    it("an inline seed call and a null are accepted", () => {
      const r = analyse({
        "invoices/ok.ts": `async function f(tx: any, c: any) {
          await tx.invoice.create({ data: { lineGrouping: await seedLineGrouping(c) } });
          await tx.invoice.create({ data: { lineGrouping: null } });
        }`,
      });
      expect(r.problems).toEqual([]);
      expect(r.ok).toEqual(["invoices/ok.ts: seeded", "invoices/ok.ts: null"]);
    });
  });
});
