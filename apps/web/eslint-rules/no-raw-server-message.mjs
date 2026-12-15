import path from "node:path";

/**
 * W-1952 (B986 / W-1933 / W-1942): finds the reads that put a server / axios message into the UI. It replaces the hand-written
 * TypeScript walker `lib/raw-message-scan.ts`; ESLint already has the parser and the scope manager, so no name resolution is
 * written here. Plain JS, no build step. Wired in `eslint.config.mjs` as `rf/no-raw-server-message` ("error") for non-test source.
 *
 * Options: `{ root, allowlist, pins }`. `root` is apps/web (paths are matched relative to it), `allowlist` is
 * `lib/raw-message-allowlist.json`, `pins` is PINNED_HANDLERS below.
 *
 * PART A, the per-file ratchet. COUNTED forms (each node counts once):
 *   - `<receiver>.message` where the receiver is a known error / body alias (see RECEIVERS), a cast or parenthesised
 *     expression (`(err as Error).message`), or a `...data` / `...response` / `...error` chain (`res.data.message`);
 *   - `response.data.error` / `.detail`;
 *   - bracket access with the literal "message": `err["message"]`;
 *   - destructuring a `message` out of an error-ish value: `const { message } = err`, `{ data: { message } } = e.response`,
 *     `({ message } = body)`.
 * A file with MORE reads than its allowlist count (or no entry) gets one error per read. A file with FEWER gets one error
 * "lower the entry to N". An allowlist entry whose file is gone is caught by `lib/raw-message-scan.test.ts`.
 *
 * PART B, pinned handlers. A pin names a file, a callee text and the number of handlers that call has. Handlers are `onError`
 * (property, shorthand or method), `.catch(h)`, `.then(ok, h)` (also after a chained `.then(...)`), and the `catch` clause of a
 * `try` that awaits the call. ANY raw read in a pinned handler is an error, whatever the file's allowlist says, and so is a
 * wrong handler count (a renamed callee finds 0).
 * FAIL CLOSED: a handler is read only when it is certain: an inline function, or an identifier with exactly one definition,
 * never reassigned, that is a function or `useCallback(function, ...)`. Anything else (a factory call, an import, a destructured
 * or member binding, a parameter, a reassigned `let`, a conditional, a spread options object) is an error: write it inline.
 * In a pinned handler ANY `message` read is an error whatever the receiver is called (`x.message`, `x["message"]`, a `message` key
 * in any object pattern, the parameter list included), plus `.data.error` / `.data.detail`. KNOWN LIMITS: passing the error on to a
 * helper (`show(err)`) or `String(err)` is not followed; `onSettled`, a key held in a variable (`q[k]`), `["error"]` and
 * `.error` / `.detail` on an alias of the body are not read. A spread in any object argument, the data included, is an error.
 *
 * OUT OF SCOPE by design (never counted, and listed here so nobody re-asks): reads of a message from a SUCCESS body or from
 * AI output, which is product content, not an error string: `refund-toast.ts` (`u.message` of an unbilled-lines list),
 * `RegulatedReportPanel` (a generated-report note), `routes/templates/[id]` (a validation list from a successful preview),
 * and the settings success banners. They use receivers outside RECEIVERS on purpose.
 *
 * An inline `eslint-disable` of this rule would hide a read silently: `lib/raw-message-scan.test.ts` fails on any such comment.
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

/**
 * W-1933: the per-file ratchet counts reads, it does not say WHERE. The payment edit save once kept a raw read in its `onError`
 * and the count did not move. A pinned surface answers with fixed copy only, and the handler count stops a rename leaving the
 * pin checking nothing (the edit save and the row Void: 2).
 */
export const PINNED_HANDLERS = [
  { file: "app/(dashboard)/invoices/[id]/page.tsx", callee: "updatePayment.mutate", handlers: 2 },
];

const CAST = new Set(["TSAsExpression", "TSNonNullExpression", "TSTypeAssertion"]);
const FN = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const INLINE_FN = new Set(["ArrowFunctionExpression", "FunctionExpression"]);

function walk(node, keys, visit) {
  visit(node);
  for (const k of keys[node.type] ?? []) {
    const c = node[k];
    for (const x of Array.isArray(c) ? c : [c])
      if (x && typeof x.type === "string") walk(x, keys, visit);
  }
}

const keyName = (p) =>
  !p.computed && p.key.type === "Identifier"
    ? p.key.name
    : p.key.type === "Literal" && typeof p.key.value === "string"
      ? p.key.value
      : null;

/** The expression a destructuring pattern reads from; null for a parameter, a catch binding or a for-of. */
function patternSource(pattern) {
  for (let cur = pattern.parent; cur; cur = cur.parent) {
    if (cur.type === "VariableDeclarator") return cur.init;
    if (cur.type === "AssignmentExpression") return cur.operator === "=" ? cur.right : null;
    if (
      !["ObjectPattern", "ArrayPattern", "Property", "AssignmentPattern", "RestElement"].includes(
        cur.type,
      )
    )
      return null;
  }
  return null;
}

const rule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          root: { type: "string" },
          allowlist: { type: "object" },
          pins: { type: "array" },
        },
        required: ["root"],
        additionalProperties: false,
      },
    ],
    messages: {
      rawRead:
        "Raw server message read `{{text}}`. Show fixed copy (genericToastCopy or a code-keyed copy map). {{allowed}}",
      lowerEntry:
        "{{file}} has {{found}} raw message read(s) but lib/raw-message-allowlist.json allows {{count}}: {{fix}}.",
      pinnedRead:
        "Raw server message read `{{text}}` in a pinned handler of `{{callee}}`: this handler shows fixed copy only.",
      unreadable:
        "This handler of `{{callee}}` cannot be read here; write it inline (an arrow function, or a const arrow function or useCallback declared once).",
      handlerCount:
        "`{{callee}}` has {{found}} handler(s) in this file but the pin expects {{expected}}. Update the pin only if the surface really changed.",
    },
  },
  create(context) {
    const { root, allowlist = {}, pins = [] } = context.options[0];
    const sc = context.sourceCode;
    const rel = path.relative(root, context.filename).split(path.sep).join("/");
    const entry = Object.hasOwn(allowlist, rel) ? allowlist[rel] : undefined;
    const pinsHere = pins.filter((p) => p.file === rel);
    const text = (n) => sc.getText(n).replace(/\s+/g, " ");
    const isParen = (n) =>
      sc.getTokenBefore(n)?.value === "(" && sc.getTokenAfter(n)?.value === ")";

    /** True when `e` holds a server error / body: an alias, a cast, a parenthesised expression or a `.data` / `.response` chain. */
    function isErrorish(e) {
      if (CAST.has(e.type) || isParen(e)) return true;
      if (e.type === "ChainExpression") return isErrorish(e.expression); // `err?.response?.data`
      if (e.type === "Identifier") return RECEIVERS.has(e.name);
      if (e.type === "MemberExpression" && !e.computed && e.property.type === "Identifier") {
        const last = e.property.name;
        return last === "data" || last === "response" || last === "error" || isErrorish(e.object);
      }
      return false;
    }

    function isRead(n, any) {
      if (n.type === "MemberExpression") {
        if (n.computed) {
          const p = n.property;
          return (
            (p.type === "Literal" && p.value === "message") ||
            (p.type === "TemplateLiteral" &&
              p.expressions.length === 0 &&
              p.quasis[0].value.cooked === "message")
          );
        }
        if (n.property.type !== "Identifier") return false;
        const name = n.property.name;
        if (name === "message") return any || isErrorish(n.object);
        return (
          (name === "error" || name === "detail") &&
          n.object.type === "MemberExpression" &&
          !n.object.computed &&
          n.object.property.name === "data"
        );
      }
      if (n.type === "Property" && n.parent.type === "ObjectPattern" && keyName(n) === "message") {
        const from = patternSource(n.parent);
        return any || (!!from && isErrorish(from));
      }
      return false;
    }

    const readsUnder = (root_, any) => {
      const hits = [];
      walk(root_, sc.visitorKeys, (n) => isRead(n, any) && hits.push(n));
      return hits;
    };

    /** The function a handler expression names, or null when it is not certain. */
    function resolveFn(e) {
      if (INLINE_FN.has(e.type)) return e;
      if (e.type !== "Identifier") return null;
      let scope = sc.getScope(e);
      let v;
      while (scope && !(v = scope.set.get(e.name))) scope = scope.upper;
      if (!v || v.defs.length !== 1) return null;
      const writes = v.references.filter((r) => r.isWrite());
      const d = v.defs[0];
      if (d.type === "FunctionName" && d.node.type === "FunctionDeclaration")
        return writes.length ? null : d.node;
      if (
        d.type !== "Variable" ||
        d.node.id.type !== "Identifier" ||
        writes.length !== 1 ||
        !writes[0].init
      )
        return null;
      const init = d.node.init;
      if (init && INLINE_FN.has(init.type)) return init;
      const c = init?.type === "CallExpression" ? init.callee : null;
      const isUseCallback =
        c &&
        (c.name === "useCallback" ||
          (c.type === "MemberExpression" && c.property.name === "useCallback"));
      return isUseCallback && init.arguments[0] && INLINE_FN.has(init.arguments[0].type)
        ? init.arguments[0]
        : null;
    }

    /** Raw reads in one handler: ANY `message` read, whatever the receiver is called, in its parameter list or body. */
    function handlerReads(params, body) {
      return [...params, body].flatMap((n) => readsUnder(n, true));
    }

    /** Every handler of one pinned call: { params, body } when readable, { bad } when not ({ skip } when it is not known to be a handler: not counted). */
    function handlersOf(call) {
      const out = [];
      const take = (e) => {
        const fn = e.type === "SpreadElement" ? null : resolveFn(e);
        if (!fn) return out.push({ bad: e });
        // The error is the first parameter. A later one is not it, but its default can read the error: `(q, t = q.message) =>`.
        const [first, ...later] = fn.params;
        const defaults = later.filter((p) => p.type === "AssignmentPattern").map((p) => p.right);
        out.push({ params: first ? [first, ...defaults] : [], body: fn.body });
      };
      call.arguments.forEach((a, i) => {
        if (a.type === "ObjectExpression") {
          for (const p of a.properties) {
            if (p.type === "SpreadElement") out.push({ bad: p, skip: true });
            else if (keyName(p) === "onError") take(p.value);
          }
        } else if (i > 0) out.push({ bad: a, skip: true });
      });
      let top = call;
      for (;;) {
        const m = top.parent;
        const outer = m.parent;
        if (
          m.type !== "MemberExpression" ||
          m.object !== top ||
          m.computed ||
          outer.type !== "CallExpression" ||
          outer.callee !== m
        )
          break;
        const name = m.property.name;
        if (name === "catch" && outer.arguments[0]) take(outer.arguments[0]);
        else if (name === "then" && outer.arguments[1]) take(outer.arguments[1]);
        else if (name === "then" && outer.arguments[0]?.type === "SpreadElement")
          out.push({ bad: outer.arguments[0], skip: true });
        else if (name !== "then" && name !== "catch" && name !== "finally") break;
        top = outer;
      }
      let awaited = false;
      for (let c = top, p = top.parent; p && !FN.has(p.type); c = p, p = p.parent) {
        awaited ||= p.type === "AwaitExpression";
        if (p.type === "TryStatement" && p.block === c && p.handler) {
          if (awaited)
            out.push({ params: p.handler.param ? [p.handler.param] : [], body: p.handler.body });
          break;
        }
      }
      return out;
    }

    return {
      "Program:exit"(program) {
        const reads = readsUnder(program, false);
        const count = entry?.count ?? 0;
        if (reads.length > count)
          for (const n of reads)
            context.report({
              node: n,
              messageId: "rawRead",
              data: {
                text: text(n),
                allowed: entry
                  ? `lib/raw-message-allowlist.json allows ${count} in this file.`
                  : "This file has no entry in lib/raw-message-allowlist.json and none may be added.",
              },
            });
        else if (reads.length < count)
          context.report({
            loc: { line: 1, column: 0 },
            messageId: "lowerEntry",
            data: {
              file: rel,
              found: reads.length,
              count,
              fix: reads.length ? `lower the entry to ${reads.length}` : "delete the entry",
            },
          });

        const seen = new Set();
        for (const pin of pinsHere) {
          let found = 0;
          walk(program, sc.visitorKeys, (n) => {
            if (n.type !== "CallExpression" || text(n.callee) !== pin.callee) return;
            for (const h of handlersOf(n)) {
              if (!h.skip) found++;
              if (h.bad)
                context.report({
                  node: h.bad,
                  messageId: "unreadable",
                  data: { callee: pin.callee },
                });
              else
                for (const r of handlerReads(h.params, h.body))
                  if (!seen.has(r)) {
                    seen.add(r);
                    context.report({
                      node: r,
                      messageId: "pinnedRead",
                      data: { text: text(r), callee: pin.callee },
                    });
                  }
            }
          });
          if (found !== pin.handlers)
            context.report({
              loc: { line: 1, column: 0 },
              messageId: "handlerCount",
              data: { callee: pin.callee, found, expected: pin.handlers },
            });
        }
      },
    };
  },
};

export default rule;
