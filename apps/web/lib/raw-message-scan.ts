import * as fs from "fs";
import * as path from "path";

import ts from "typescript";

/**
 * B986 scan helper: finds the reads that put a server / axios message into the UI. Used by the static pin
 * `raw-message-scan.test.ts` and by `toast-no-raw-message.test.ts`.
 *
 * It walks the TypeScript AST (not a regex over text), so comments, strings, regexes, template text and JSX text can never
 * hide or fake a read, and an apostrophe in JSX text or a `/>` after a quoted attribute cannot blank the rest of a line.
 *
 * COUNTED forms (each node counts once):
 *   - `<receiver>.message` where the receiver is a known error / body alias (see RECEIVERS), a cast or parenthesised
 *     expression (`(err as Error).message`), or a `...data` / `...response` chain (`res.data.message`);
 *   - `response.data.error` / `.detail`;
 *   - bracket access with the literal "message": `err["message"]`;
 *   - destructuring a `message` out of an error-ish value: `const { message } = err`, `{ data: { message } } = e.response`,
 *     `({ message } = body)`.
 *
 * OUT OF SCOPE by design (never counted, and listed here so nobody re-asks): reads of a message from a SUCCESS body or from
 * AI output, which is product content, not an error string: `refund-toast.ts` (`u.message` of an unbilled-lines list),
 * `RegulatedReportPanel` (a generated-report note), `routes/templates/[id]` (a validation list from a successful preview),
 * and the settings success banners. They use receivers outside RECEIVERS on purpose.
 */

/** Receivers that carry a server / axios body, error or plan-gate payload in this codebase. */
const RECEIVERS = new Set([
  "err",
  "error",
  "e",
  "ex",
  "exc",
  "data",
  "body",
  "payload",
  "res",
  "resp",
  "response",
  "result",
  "d",
  "gate",
  "errData",
  "errBody",
  "errorBody",
]);

const isCastLike = (n: ts.Node): boolean =>
  ts.isParenthesizedExpression(n) ||
  ts.isAsExpression(n) ||
  ts.isNonNullExpression(n) ||
  ts.isTypeAssertionExpression(n);

/** True when `e` is a value that holds a server error / body (an alias, a cast, or a `.data` / `.response` chain). */
function isErrorish(e: ts.Expression, extra?: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(e)) return RECEIVERS.has(e.text) || !!extra?.has(e.text);
  if (isCastLike(e)) return true;
  if (ts.isPropertyAccessExpression(e)) {
    const last = e.name.text;
    return (
      last === "data" || last === "response" || last === "error" || isErrorish(e.expression, extra)
    );
  }
  return false;
}

/** The expression a destructuring pattern reads from (the declaration initializer, or the right side of `=`). */
function sourceOfPattern(n: ts.Node): ts.Expression | null {
  let cur: ts.Node | undefined = n;
  while (cur) {
    if (ts.isVariableDeclaration(cur)) return cur.initializer ?? null;
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      return cur.right;
    if (ts.isParameter(cur)) return null;
    cur = cur.parent;
  }
  return null;
}

function parse(src: string, kind: "ts" | "tsx"): ts.SourceFile {
  return ts.createSourceFile(
    kind === "tsx" ? "x.tsx" : "x.ts",
    src,
    ts.ScriptTarget.Latest,
    true,
    kind === "tsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/** Every raw message read under `root` (the node itself included), with its start offset. */
function readsUnder(
  sf: ts.SourceFile,
  root: ts.Node,
  extra?: ReadonlySet<string>,
): Array<{ at: number; text: string }> {
  const hits: Array<{ at: number; text: string }> = [];
  const hit = (n: ts.Node) =>
    hits.push({ at: n.getStart(sf), text: n.getText(sf).replace(/\s+/g, " ") });
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n)) {
      const name = n.name.text;
      if (name === "message" && isErrorish(n.expression, extra)) hit(n);
      else if (
        (name === "error" || name === "detail") &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "data"
      )
        hit(n);
    } else if (ts.isElementAccessExpression(n)) {
      const arg = n.argumentExpression;
      if (ts.isStringLiteralLike(arg) && arg.text === "message") hit(n);
    } else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName ?? n.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === "message") {
        const from = sourceOfPattern(n.parent);
        if (from && isErrorish(from, extra)) hit(n);
      }
    } else if (
      (ts.isShorthandPropertyAssignment(n) || ts.isPropertyAssignment(n)) &&
      n.name.getText(sf) === "message" &&
      ts.isObjectLiteralExpression(n.parent)
    ) {
      // destructuring ASSIGNMENT: `({ message } = body)`
      const bin = n.parent.parent;
      if (
        bin &&
        ts.isBinaryExpression(bin) &&
        bin.left === n.parent &&
        bin.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        isErrorish(bin.right, extra)
      )
        hit(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return hits.sort((a, b) => a.at - b.at);
}

/** Every raw message read in `src`, in source order. `kind` picks the parser mode (`.ts` vs `.tsx`). */
export function rawMessageReads(src: string, kind: "ts" | "tsx" = "tsx"): string[] {
  const sf = parse(src, kind);
  return readsUnder(sf, sf).map((h) => h.text);
}

/**
 * W-1933: the raw reads inside the `onError` of every `<callee>(...)` call (for example `updatePayment.mutate`). The B986
 * ratchet counts reads per FILE, so a surface that is still allowlisted could add or keep a raw read in a handler that must show
 * fixed copy only and the count would not name it. This names the handler: a surface pins its own `onError` at ZERO here.
 */
export function rawMessageReadsInOnError(
  src: string,
  callee: string | RegExp,
  kind: "ts" | "tsx" = "tsx",
): string[] {
  return scanOnError(src, callee, kind).reads;
}

/** Like `rawMessageReadsInOnError`, but each read carries its 1-based line, so a failing pin can name where to look. */
export function locatedRawMessageReadsInOnError(
  src: string,
  callee: string | RegExp,
  kind: "ts" | "tsx" = "tsx",
): Array<{ line: number; text: string }> {
  return scanOnError(src, callee, kind).located;
}

/** How many `onError` handlers `<callee>(...)` calls carry in `src`: a pin asserts this first so a rename cannot leave it checking nothing. */
export function onErrorHandlerCount(
  src: string,
  callee: string | RegExp,
  kind: "ts" | "tsx" = "tsx",
): number {
  return scanOnError(src, callee, kind).handlers;
}

/** The function nodes a handler expression stands for: an empty list is an opaque (counted, unreadable) handler; null is not a handler. */
type Handler = ts.Node[] | null;

const unwrap = (e: ts.Expression): ts.Expression => {
  let cur = e;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur))
    cur = cur.expression;
  return cur;
};

/** The initializer / function a name is bound to, looked up from `from` outward through the enclosing blocks (innermost first). */
function lookupBinding(name: string, from: ts.Node): ts.Node | null {
  for (let cur: ts.Node | undefined = from.parent; cur; cur = cur.parent) {
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur) && !ts.isModuleBlock(cur)) continue;
    for (const st of cur.statements) {
      if (ts.isFunctionDeclaration(st) && st.name?.text === name) return st;
      if (ts.isVariableStatement(st))
        for (const d of st.declarationList.declarations)
          if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer)
            return d.initializer;
    }
  }
  return lookupByName(name, from);
}

/** Master's fallback: the first function-valued declaration of `name` anywhere in the file (a destructured or unresolved binding). */
function lookupByName(name: string, from: ts.Node): ts.Node | null {
  let found: ts.Node | null = null;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) found = n;
    else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.initializer &&
      (ts.isArrowFunction(n.initializer) ||
        ts.isFunctionExpression(n.initializer) ||
        ts.isCallExpression(n.initializer))
    )
      found = n.initializer;
    else ts.forEachChild(n, visit);
  };
  visit(from.getSourceFile());
  return found;
}

/** `e` as a function node: an inline function, or a name bound (in scope of `at`) to a function declaration or function value. */
function asFunction(e: ts.Expression, at: ts.Node): ts.Node | null {
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
  if (!ts.isIdentifier(e)) return null;
  const b = lookupBinding(e.text, at);
  if (!b) return null;
  if (ts.isFunctionDeclaration(b)) return b;
  return ts.isArrowFunction(b) || ts.isFunctionExpression(b) ? b : null;
}

/** The right sides of `name = ...` assignments inside the block that declares `name` (a `let` handler reassigned later). */
function assignmentsTo(name: string, from: ts.Node): ts.Expression[] {
  for (let cur: ts.Node | undefined = from.parent; cur; cur = cur.parent) {
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue;
    const declares = cur.statements.some(
      (st) =>
        ts.isVariableStatement(st) &&
        st.declarationList.declarations.some(
          (d) => ts.isIdentifier(d.name) && d.name.text === name,
        ),
    );
    if (!declares) continue;
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        n.left.text === name
      )
        out.push(n.right);
      ts.forEachChild(n, visit);
    };
    visit(cur);
    return out;
  }
  return [];
}

/** The function a returned expression of `fn` is (one hop: `(retry) => (err) => ...` or `{ return (err) => ... }`). */
function returnedFunction(fn: ts.Node): ts.Node | null {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn) && !ts.isFunctionDeclaration(fn))
    return null;
  const body = fn.body;
  if (!body) return null;
  if (!ts.isBlock(body)) {
    return asFunction(unwrap(body), body);
  }
  let found: ts.Node | null = null;
  const visit = (n: ts.Node): void => {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) {
      found = asFunction(unwrap(n.expression), n);
      return;
    }
    ts.forEachChild(n, visit);
  };
  body.statements.forEach(visit);
  return found;
}

/**
 * The function a handler expression names, resolved by SCOPE (the nearest enclosing declaration wins, never the first
 * same-named one in the file): an inline function, a name (through `useCallback(...)` and plain aliases), or one hop through a
 * local factory (`guard(...)` returning the handler). A factory that cannot be resolved (imported) is "opaque": counted, no
 * reads. An unresolvable plain name is null (not counted).
 */
function resolveHandler(e: ts.Expression, at: ts.Node, depth = 0): Handler {
  if (depth > 4) return null;
  const x = unwrap(e);
  if (ts.isFunctionExpression(x) || ts.isArrowFunction(x)) return [x];
  if (ts.isIdentifier(x)) {
    const b = lookupBinding(x.text, at);
    const later = assignmentsTo(x.text, at);
    const found: ts.Node[] = [];
    let any = false;
    const add = (r: Handler) => {
      if (r) {
        any = true;
        found.push(...r);
      }
    };
    if (b)
      add(ts.isFunctionDeclaration(b) ? [b] : resolveHandler(b as ts.Expression, b, depth + 1));
    for (const rhs of later) add(resolveHandler(rhs, rhs, depth + 1));
    return any ? found : null;
  }
  if (ts.isCallExpression(x)) {
    const callee = x.expression.getText();
    if (/(^|\.)useCallback$/.test(callee) && x.arguments[0])
      return resolveHandler(x.arguments[0], at, depth + 1);
    // the factory's own function arguments are handler code too (`withGate((err) => toast(err.message))`)
    const args: ts.Node[] = [];
    for (const a of x.arguments) {
      const r = resolveHandler(a, at, depth + 1);
      if (r) args.push(...r);
    }
    const f = ts.isIdentifier(x.expression) ? resolveHandler(x.expression, at, depth + 1) : null;
    if (f && f.length === 1) {
      const ret = returnedFunction(f[0]);
      return ret ? [ret, ...args] : args;
    }
    return ts.isIdentifier(x.expression) || ts.isPropertyAccessExpression(x.expression)
      ? args
      : null;
  }
  return null;
}

/**
 * Raw reads in one handler: its first parameter is the error whatever it is called, a local alias of the error
 * (`const b = err.response.data; b.message`) is one too, and a `message` pulled out of the FIRST parameter's pattern
 * (`({ response: { data: { message } } }) =>`) is a read. A later parameter (`(err, { message }) =>`) is not the error.
 * `params` overrides the parameter list (a catch clause's variable).
 */
function handlerReads(
  sf: ts.SourceFile,
  fn: ts.Node,
  params: readonly { name: ts.BindingName }[] = (fn as ts.FunctionLikeDeclaration).parameters ?? [],
): Array<{ at: number; text: string }> {
  const extra = new Set<string>();
  const first = params[0];
  if (first && ts.isIdentifier(first.name)) extra.add(first.name.text);
  const hits: Array<{ at: number; text: string }> = [];
  if (first && ts.isObjectBindingPattern(first.name)) {
    const visit = (n: ts.Node): void => {
      if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
        const key = n.propertyName ?? n.name;
        if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === "message")
          hits.push({ at: n.getStart(sf), text: n.getText(sf).replace(/\s+/g, " ") });
      }
      ts.forEachChild(n, visit);
    };
    visit(first.name);
  }
  for (let pass = 0; pass < 2; pass++) {
    const collect = (n: ts.Node): void => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        isErrorish(n.initializer, extra)
      )
        extra.add(n.name.text);
      ts.forEachChild(n, collect);
    };
    collect(fn);
  }
  return [...hits, ...readsUnder(sf, fn, extra)];
}

/** `callee` is the call's exact text (`updatePayment.mutate`) or a pattern over it (`/\.(mutate|mutateAsync)$/`). */
function scanOnError(src: string, callee: string | RegExp, kind: "ts" | "tsx") {
  const sf = parse(src, kind);
  const out: Array<{ at: number; text: string }> = [];
  let handlers = 0;
  const matches = (e: ts.Expression) =>
    typeof callee === "string" ? e.getText(sf) === callee : callee.test(e.getText(sf));
  const take = (e: ts.Expression, at: ts.Node) => {
    const fn = resolveHandler(e, at);
    if (!fn) return;
    handlers++;
    for (const f of fn) out.push(...handlerReads(sf, f));
  };
  /** True when `e` is `<callee>(...)` possibly followed by `.then(...)` / `.catch(...)` / `.finally(...)` links. */
  const rootedAtCallee = (e: ts.Expression): boolean => {
    let cur = unwrap(e);
    while (
      ts.isCallExpression(cur) &&
      ts.isPropertyAccessExpression(cur.expression) &&
      ["then", "catch", "finally"].includes(cur.expression.name.text)
    )
      cur = unwrap(cur.expression.expression);
    return ts.isCallExpression(cur) && matches(cur.expression);
  };
  const callsCallee = (root: ts.Node): boolean => {
    let hit = false;
    const v = (n: ts.Node): void => {
      if (hit) return;
      if (ts.isCallExpression(n) && matches(n.expression)) hit = true;
      else ts.forEachChild(n, v);
    };
    v(root);
    return hit;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && matches(n.expression)) {
      const find = (c: ts.Node): void => {
        if (ts.isPropertyAssignment(c) && c.name.getText(sf) === "onError") take(c.initializer, c);
        else if (ts.isShorthandPropertyAssignment(c) && c.name.text === "onError") take(c.name, c);
        else if (ts.isMethodDeclaration(c) && c.name.getText(sf) === "onError") {
          handlers++;
          out.push(...handlerReads(sf, c));
        } else ts.forEachChild(c, find);
      };
      n.arguments.forEach(find);
    }
    // `<callee>(...)[.then(ok)...].catch(handler)` and `.then(ok, onRejected)`: the rejection handler of a mutateAsync
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const link = n.expression.name.text;
      const recv = n.expression.expression;
      if (link === "catch" && n.arguments[0] && rootedAtCallee(recv)) take(n.arguments[0], n);
      else if (link === "then" && n.arguments[1] && rootedAtCallee(recv)) take(n.arguments[1], n);
    }
    // `try { await <callee>(...) } catch (err) { ... }`: the catch clause is the handler
    if (ts.isTryStatement(n) && n.catchClause && callsCallee(n.tryBlock)) {
      const v = n.catchClause.variableDeclaration;
      handlers++;
      out.push(...handlerReads(sf, n.catchClause.block, v ? [v] : []));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const seen = new Set<number>();
  const uniq = out.filter((h) => (seen.has(h.at) ? false : (seen.add(h.at), true)));
  const sorted = uniq.sort((a, b) => a.at - b.at);
  return {
    handlers,
    reads: sorted.map((h) => h.text),
    located: sorted.map((h) => ({
      line: sf.getLineAndCharacterOfPosition(h.at).line + 1,
      text: h.text,
    })),
  };
}

const SKIP_DIRS = new Set(["node_modules", ".next", "e2e", "coverage", ".turbo", "dist"]);

/** Non-test .ts/.tsx source files under `dir`, skipping build output and this scanner itself. */
export function walkSources(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(ent.name)) walkSources(path.join(dir, ent.name), out);
    } else if (
      /\.(ts|tsx)$/.test(ent.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(ent.name) &&
      ent.name !== "raw-message-scan.ts"
    ) {
      out.push(path.join(dir, ent.name));
    }
  }
  return out;
}

/** The WALKER: raw read count per file (posix path relative to `root`), for every file with at least one. */
export function scanTree(root: string): Record<string, number> {
  const found: Record<string, number> = {};
  for (const f of walkSources(root)) {
    const n = rawMessageReads(fs.readFileSync(f, "utf8"), f.endsWith(".tsx") ? "tsx" : "ts").length;
    if (n > 0) found[path.relative(root, f).split(path.sep).join("/")] = n;
  }
  return found;
}
