import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import baseline from "./caller-error-toast-baseline.json";

/**
 * STRUCTURAL PIN (W-2529: one failure, one toast). A mutation hook in lib/api whose caller toasts the error itself
 * (`mutate(_, { onError })`, or `mutateAsync` inside try/catch or `.catch`) must set `meta.localErrorToast`, or accept
 * the option AND be handed it by that caller. Otherwise the app-wide handler toasts the same failure again.
 * The baseline lists the pairs still open; it only shrinks. Not seen: a predicate that opts out of too few errors
 * (pin that with a behaviour test), and handlers passed by name or through props.
 */
const WEB_ROOT = path.resolve(__dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "__tests__") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) out.push(full);
  }
  return out;
}
const parse = (f: string) =>
  ts.createSourceFile(
    f,
    fs.readFileSync(f, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
const each = (n: ts.Node, visit: (n: ts.Node) => void) => {
  visit(n);
  n.forEachChild((c) => each(c, visit));
};
const toasts = (n: ts.Node) => /toast/i.test(n.getText());

type Hook = { meta: boolean; option: boolean };
const hooks = new Map<string, Hook>();
for (const f of walk(path.join(WEB_ROOT, "lib/api"))) {
  parse(f).forEachChild((n) => {
    if (!ts.isFunctionDeclaration(n) || !n.name || !/\buseMutation\b/.test(n.getText())) return;
    hooks.set(n.name.text, {
      meta: /localErrorToast/.test(n.getText()),
      option: n.parameters.some((p) => /localErrorToast|LocalErrorToastOption/.test(p.getText())),
    });
  });
}

/** Does this `x.mutate(...)` / `x.mutateAsync(...)` call site toast its own failure? */
function ownsAToast(call: ts.CallExpression, method: string): boolean {
  if (method === "mutate") {
    const options = call.arguments[1];
    if (!options || !ts.isObjectLiteralExpression(options)) return false;
    return options.properties.some((p) => p.name?.getText() === "onError" && toasts(p));
  }
  const after = call.parent;
  if (ts.isPropertyAccessExpression(after) && after.name.text === "catch")
    return toasts(after.parent);
  for (let c: ts.Node = call; c.parent; c = c.parent) {
    const t = c.parent;
    if (ts.isTryStatement(t) && c === t.tryBlock && t.catchClause) return toasts(t.catchClause);
  }
  return false;
}

/** "useHook <- file" for every self-toasting call whose hook leaves the app-wide toast on. */
function openPairs(): string[] {
  const open = new Set<string>();
  for (const f of ["app", "components", "lib"].flatMap((d) => walk(path.join(WEB_ROOT, d)))) {
    const source = parse(f);
    const vars = new Map<string, { hook: string; args: string }>();
    each(source, (n) => {
      if (!ts.isVariableDeclaration(n) || !n.initializer || !ts.isCallExpression(n.initializer))
        return;
      const hook = n.initializer.expression.getText();
      const args = n.initializer.arguments.map((a) => a.getText()).join();
      if (hooks.has(hook)) vars.set(n.name.getText(), { hook, args });
    });
    each(source, (n) => {
      if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
      const method = n.expression.name.text;
      const used = vars.get(n.expression.expression.getText());
      if (!used || (method !== "mutate" && method !== "mutateAsync") || !ownsAToast(n, method))
        return;
      const { meta, option } = hooks.get(used.hook)!;
      if (meta && (!option || /localErrorToast/.test(used.args))) return;
      open.add(`${used.hook} <- ${path.relative(WEB_ROOT, f).split(path.sep).join("/")}`);
    });
  }
  return [...open].sort();
}

describe("W-2529 pin: a hook whose caller toasts its own error sets localErrorToast", () => {
  const open = openPairs();

  it("scans real hooks (the scan is not silently empty)", () => {
    expect(hooks.size).toBeGreaterThan(300);
    expect(hooks.get("useSendInvoiceEmail")).toEqual({ meta: true, option: true });
  });
  it("no new double-toasting pair", () => {
    expect(open.filter((p) => !baseline.open.includes(p))).toEqual([]);
  });
  it("a fixed pair leaves the baseline", () => {
    expect(baseline.open.filter((p) => !open.includes(p))).toEqual([]);
  });
});
