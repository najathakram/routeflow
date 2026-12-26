/**
 * W-2952: a paged read (`skip` or `cursor`) whose order does not end in a unique key lets the
 * database put tied rows in any order on each page, so rows repeat and others never show.
 * This scans every Prisma read under `apps/api/src` and fails on such an order, or on one it
 * cannot read. Unique keys come from the schema, so there is no allowlist.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC = path.resolve(__dirname, "..");
const SCHEMA = path.resolve(SRC, "../prisma/schema");

/** model delegate name -> sets of fields that are unique inside one tenant. */
function uniqueKeys(): Map<string, string[][]> {
  const text = fs
    .readdirSync(SCHEMA)
    .map((f) => fs.readFileSync(path.join(SCHEMA, f), "utf8"))
    .join("\n");
  const out = new Map<string, string[][]>();
  for (const [, name, body] of text.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)) {
    const keys: string[][] = [];
    for (const [, field] of body!.matchAll(/^\s+(\w+)\s.*@(?:id|unique)\b/gm)) keys.push([field!]);
    for (const [, list] of body!.matchAll(/^\s+@@(?:id|unique)\(\[([^\]]+)\]/gm)) {
      keys.push(list!.split(",").map((f) => f.trim().replace(/\(.*/, "")));
    }
    out.set(
      name![0]!.toLowerCase() + name!.slice(1),
      // tenantId narrows a composite key; alone (one row per tenant) it is the key
      keys.map((k) => (k.length > 1 ? k.filter((f) => f !== "tenantId") : k)),
    );
  }
  return out;
}

/** Every order (as a key list) the expression can evaluate to; null = cannot be read. */
function orders(node: ts.Expression, file: ts.SourceFile, depth = 0): string[][] | null {
  if (depth > 6) return null;
  const go = (n: ts.Expression) => orders(n, file, depth + 1);
  const all = (parts: (string[][] | null)[]) =>
    parts.some((p) => !p) ? null : (parts.flat() as string[][]);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return go(node.expression);
  if (ts.isObjectLiteralExpression(node)) {
    return [node.properties.map((p) => p.name?.getText(file) ?? "?")];
  }
  if (ts.isArrayLiteralExpression(node)) {
    let acc: string[][] = [[]];
    for (const el of node.elements) {
      const next = go(ts.isSpreadElement(el) ? el.expression : el);
      if (!next) return null;
      acc = acc.flatMap((a) => next.map((b) => [...a, ...b]));
    }
    return acc;
  }
  if (ts.isConditionalExpression(node)) return all([go(node.whenTrue), go(node.whenFalse)]);
  if (ts.isBinaryExpression(node)) return all([go(node.left), go(node.right)]);
  if (ts.isElementAccessExpression(node)) {
    // a sort whitelist: `validSortFields[sortBy]` — every value must qualify
    const map = initializer(node.expression, file);
    if (!map || !ts.isObjectLiteralExpression(map)) return null;
    return all(map.properties.map((p) => (ts.isPropertyAssignment(p) ? go(p.initializer) : null)));
  }
  if (ts.isCallExpression(node)) {
    // an order builder (`invoiceListOrderBy()`): every value it returns must qualify
    const built = builders().get(node.expression.getText(file));
    return built ? all(built.returns.map((r) => orders(r, built.file, depth + 1))) : null;
  }
  const init = initializer(node, file);
  return init ? go(init) : null;
}

let found: Map<string, { file: ts.SourceFile; returns: ts.Expression[] }> | undefined;
/** Every `function ...OrderBy` in the tree, with what it returns. */
function builders() {
  if (found) return found;
  found = new Map();
  for (const f of sources(SRC)) {
    const source = fs.readFileSync(f, "utf8");
    if (!/function \w*OrderBy\b/.test(source)) continue;
    const file = ts.createSourceFile(f, source, ts.ScriptTarget.Latest, true);
    for (const fn of file.statements.filter(ts.isFunctionDeclaration)) {
      const returns: ts.Expression[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isReturnStatement(n) && n.expression) returns.push(n.expression);
        ts.forEachChild(n, visit);
      };
      visit(fn);
      found.set(fn.name!.text, { file, returns });
    }
  }
  return found;
}

/** The value of the nearest `const name = ...` above the use. */
function initializer(node: ts.Expression, file: ts.SourceFile): ts.Expression | undefined {
  if (!ts.isIdentifier(node)) return undefined;
  let found: ts.Expression | undefined;
  const visit = (n: ts.Node) => {
    if (n.pos > node.pos && found) return;
    if (ts.isVariableDeclaration(n) && n.name.getText(file) === node.text && n.initializer) {
      found = n.initializer;
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return found;
}

export interface PagedRead {
  where: string;
  model: string;
  problem: string | null;
}

export function pagedReads(fileName: string, source: string, unique = uniqueKeys()): PagedRead[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: PagedRead[] = [];
  const visit = (node: ts.Node) => {
    ts.forEachChild(node, visit);
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (!["findMany", "findFirst", "groupBy"].includes(node.expression.name.text)) return;
    const arg = node.arguments[0];
    const object = arg && (ts.isObjectLiteralExpression(arg) ? arg : initializer(arg, file));
    if (!object || !ts.isObjectLiteralExpression(object)) return;
    const paged = object.properties.some((p) => {
      if (!ts.isSpreadAssignment(p)) return /^(skip|cursor)$/.test(p.name!.getText(file));
      const spread = initializer(p.expression, file) ?? p.expression;
      return /\b(skip|cursor)\b/.test(spread.getText(file));
    });
    if (!paged) return;
    const target = node.expression.expression;
    const model = ts.isPropertyAccessExpression(target) ? target.name.text : target.getText(file);
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    const prop = object.properties.find((p) => p.name?.getText(file) === "orderBy");
    const value = !prop
      ? undefined
      : ts.isPropertyAssignment(prop)
        ? prop.initializer
        : (prop as ts.ShorthandPropertyAssignment).name;
    const lists = value ? orders(value, file) : [];
    const keys = unique.get(model) ?? [["id"]];
    const total = (order: string[]) =>
      keys.some((k) => k.every((f) => order.includes(f)) && k.includes(order[order.length - 1]!));
    const problem = !value
      ? 'no orderBy: add one that ends in { id: "asc" }'
      : !lists
        ? "orderBy the guard cannot read: write it as a literal, or a function named ...OrderBy"
        : lists.every(total)
          ? null
          : `order [${lists.find((l) => !total(l))!.join(", ")}] does not end in a unique key: add ` +
            `{ id: "<same direction>" } as the last entry of orderBy`;
    out.push({ where: `${fileName}:${line}`, model, problem });
  };
  visit(file);
  return out;
}

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sources(full);
    return /(?<!\.spec|\.fixtures|\.d)\.ts$/.test(e.name) ? [full] : [];
  });
}

describe("paged reads end in a unique order key (W-2952)", () => {
  const unique = uniqueKeys();

  it("the scanner sees a tied order, a missing one and a tied sort option", () => {
    const probe = `
      const byName = { paidAt: [{ paidAt: "desc" }, { id: "desc" }], amount: { amount: "asc" } };
      prisma.invoicePayment.findMany({ skip, take, orderBy: { paidAt: "desc" } });
      prisma.invoicePayment.findMany({ skip, take });
      prisma.invoicePayment.findMany({ skip, take, orderBy: byName[sortBy] });
      prisma.invoicePayment.findMany({ skip, take, orderBy: [{ paidAt: "desc" }, { id: "desc" }] });
    `;
    expect(pagedReads("probe.ts", probe, unique).map((r) => !!r.problem)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it("finds none that can lose or repeat a row", () => {
    const reads = sources(SRC).flatMap((f) =>
      pagedReads(path.relative(SRC, f), fs.readFileSync(f, "utf8"), unique),
    );
    expect(reads.length).toBeGreaterThan(30);
    expect(
      reads.filter((r) => r.problem).map((r) => `${r.where} ${r.model}: ${r.problem}`),
    ).toEqual([]);
  });
});
