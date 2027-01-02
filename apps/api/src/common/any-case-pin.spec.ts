/**
 * W-4072 — static guard: Prisma runs an insensitive `equals` / `not` as ILIKE, so the text is a pattern. Every such
 * comparison goes through `sameAnyCase` (common/any-case.ts). An insensitive `in` is literal; the text searches
 * (`contains`, `startsWith`, `endsWith`) are patterns on purpose until they get their own helper.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC_ROOT = path.resolve(__dirname, "..");
const HELPER = path.join(SRC_ROOT, "common", "any-case.ts");
const ALLOWED = new Set(["contains", "startsWith", "endsWith", "in", "mode"]);

/** The insensitive filters in `source`, and the lines of those that hold anything but an allowed operator. */
export function scan(source: string): { seen: number; bare: number[] } {
  const file = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const bare: number[] = [];
  let seen = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const insensitive = node.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          p.name.getText() === "mode" &&
          p.initializer.getText().includes("insensitive"),
      );
      if (insensitive) {
        seen += 1;
        if (!node.properties.every((p) => p.name && ALLOWED.has(p.name.getText()))) {
          bare.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { seen, bare };
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (full.endsWith(".ts") && !full.endsWith(".spec.ts") && full !== HELPER) out.push(full);
  }
  return out;
}

describe("no bare insensitive equals in apps/api/src (W-4072)", () => {
  it.each([
    `const w = { sku: { equals: code, mode: "insensitive" } };`,
    `const eq = (equals: string) => ({ equals, mode: "insensitive" as const });`,
    `const w = { name: { not: typed, mode: Prisma.QueryMode.insensitive } };`,
    `const w = { name: { ...filter, mode: "insensitive" } };`,
  ])("sees %s", (source) => {
    expect(scan(source).bare).toEqual([1]);
  });

  it("finds none, among the insensitive filters it reads", () => {
    const found = sourceFiles(SRC_ROOT).map((file) => ({
      file: path.relative(SRC_ROOT, file).replace(/\\/g, "/"),
      ...scan(fs.readFileSync(file, "utf8")),
    }));

    expect(found.reduce((n, f) => n + f.seen, 0)).toBeGreaterThan(50);
    expect(found.flatMap((f) => f.bare.map((line) => `${f.file}:${line}`))).toEqual([]);
  });
});
