/** @jest-environment node */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * W-3899: a form pressed before the page's script runs is sent by the browser itself, so every
 * account form states its method. Read per file: a file with a password field, or a forgot-password
 * page, has method="post" on each of its forms. There is no allow list.
 */
const REPO = path.join(__dirname, "../../..");
const SKIP = /(^|\/)(node_modules|e2e|test-utils|coverage|__tests__|\.[^/]+)\/|\.(test|spec)\.tsx$/;
const KNOWN_FILES = 15;

function sources(dir: string): string[] {
  return readdirSync(path.join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (SKIP.test(e.isDirectory() ? `${rel}/` : rel)) return [];
    return e.isDirectory() ? sources(rel) : rel.endsWith(".tsx") ? [rel] : [];
  });
}

/** The lines of every form in an account file, and of those that do not say method="post". */
function accountForms(file: string, text: string) {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let account = file.includes("/forgot-password/");
  const forms: number[] = [];
  const silent: number[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(src);
      const attr = (name: string) =>
        node.attributes.properties
          .find((p) => ts.isJsxAttribute(p) && p.name.getText(src) === name)
          ?.getText(src) ?? "";
      // Also `type={show ? "text" : "password"}`.
      if (tag === "PasswordInput" || /["'`]password["'`]/.test(attr("type"))) account = true;
      if (tag === "form") {
        const line = src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1;
        forms.push(line);
        if (attr("method") !== 'method="post"') silent.push(line);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return account ? { forms, silent } : { forms: [], silent: [] };
}

describe("account forms (W-3899)", () => {
  const found = [...sources("apps/web"), ...sources("packages/ui/src")]
    .map((file) => ({ file, ...accountForms(file, readFileSync(path.join(REPO, file), "utf8")) }))
    .filter((f) => f.forms.length > 0);

  it("the scan finds the known forms", () => {
    expect(found.length).toBeGreaterThanOrEqual(KNOWN_FILES);
    const probe = (field: string, form: string) =>
      accountForms("probe.tsx", `const a = <${form}>${field}</form>;`).silent;
    expect(probe("<PasswordInput />", "form onSubmit={go}")).toEqual([1]);
    expect(probe('<input type={show ? "text" : "password"} />', "form")).toEqual([1]);
    expect(probe('<input type="password" />', 'form method="get"')).toEqual([1]);
    expect(probe('<input type="password" />', 'form method="post"')).toEqual([]);
    expect(probe('<input type="text" />', "form")).toEqual([]);
  });

  it("every account form states its method", () => {
    expect(found.flatMap((f) => f.silent.map((line) => `${f.file}:${line}`))).toEqual([]);
  });
});
