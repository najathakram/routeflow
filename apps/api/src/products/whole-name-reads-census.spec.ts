import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import * as ts from "typescript";

/**
 * W-3743: a read that takes a product's flavor also takes its mark. Without `nameIsWhole` a complete name is
 * built again from the family's name. A read that never shows a name goes in EXCEPTIONS as "file" -> why.
 */
const EXCEPTIONS: Record<string, string> = {};

const SRC = join(__dirname, "..");

const selectsTrue = (o: ts.ObjectLiteralExpression, key: string) =>
  o.properties.some(
    (p) =>
      ts.isPropertyAssignment(p) &&
      p.name.getText() === key &&
      p.initializer.kind === ts.SyntaxKind.TrueKeyword,
  );

function flavorSelects(file: string, text: string): Array<{ at: string; marked: boolean }> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Array<{ at: string; marked: boolean }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node) && selectsTrue(node, "variantName")) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      found.push({ at: `${file}:${line}`, marked: selectsTrue(node, "nameIsWhole") });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("every read of a flavor reads its mark (W-3743)", () => {
  const selects = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".spec.ts"))
    .map((f) => ({ file: relative(SRC, join(SRC, f)).split(sep).join("/"), path: join(SRC, f) }))
    .map(({ file, path }) => ({ file, text: readFileSync(path, "utf8") }))
    .filter(({ text }) => text.includes("variantName: true"))
    .flatMap(({ file, text }) =>
      flavorSelects(file, text).map((s) => ({ ...s, excused: file in EXCEPTIONS })),
    );

  it("finds the reads", () => {
    expect(selects.length).toBeGreaterThanOrEqual(12);
  });

  it("has no read without the mark", () => {
    expect(selects.filter((s) => !s.marked && !s.excused).map((s) => s.at)).toEqual([]);
  });

  it("catches a read that forgets it", () => {
    expect(flavorSelects("x.ts", "f({ select: { name: true, variantName: true } })")).toEqual([
      { at: "x.ts:1", marked: false },
    ]);
  });
});
