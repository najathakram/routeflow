#!/usr/bin/env node
/**
 * Hygiene C1 (SA-065 recipe): proves a method body moved out of a class into a module function is verbatim.
 *
 *   node scripts/verbatim-move-check.mjs --old <[ref:]file> --new <[ref:]file> [--methods a,b] [--reflow] [--json]
 *
 * `<ref>:<file>` reads the file at a git ref (`origin/master:apps/api/src/invoices/invoices.service.ts`); a plain
 * path reads the working tree. Every named function on both sides is matched by name: class methods, function
 * declarations, and `const f = (...) => { ... }`. `--methods` names the set; without it, every name present on both
 * sides, and no common name at all is a failure (never a vacuous pass).
 *
 * The ONLY rewrites allowed on the old body: `this.m(` -> `deps.svc.m(` (a call back through the service) and
 * `this.x` -> `deps.x` (a field: prisma, gateway, ...). Both bodies are then dedented to their own margin (a class
 * method sits two columns deeper than a module function) and CRLF is read as LF. The rest must be byte-equal.
 * `--reflow` also ignores whitespace and trailing commas (a prettier re-wrap after `deps.svc.` made a line longer);
 * every token must still match. The output prints each method's `tx.` and `prisma` counts, old and new.
 *
 * Exit 0 all verbatim, 1 any method differs or is missing, 2 usage. Pinned by scripts/verbatim-move-check.test.mjs.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";

/** Reads `<ref>:<path>` through git, or a plain path (a Windows drive letter is a path, not a ref). */
export function readSource(spec, { cwd = process.cwd() } = {}) {
  const ref = /^[A-Za-z]:[\\/]/.test(spec) ? -1 : spec.indexOf(":");
  if (ref > 0) {
    return execFileSync("git", ["show", spec], { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
  }
  return readFileSync(spec, "utf8");
}

/** name -> body text (the `{ ... }` block) of every named function with a body. The first of a name wins. */
export function functionBodies(fileName, text) {
  const sf = ts.createSourceFile(
    fileName,
    text.replace(/\r\n/g, "\n"),
    ts.ScriptTarget.Latest,
    true,
  );
  const out = new Map();
  const add = (name, body) => {
    if (name && body && ts.isBlock(body) && !out.has(name)) out.set(name, body.getText(sf));
  };
  const visit = (node) => {
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) {
      add(node.name.getText(sf), node.body);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) add(node.name.text, init.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** The two allowed rewrites: `this.m(` -> `deps.svc.m(`, `this.x` -> `deps.x`. */
export function rewriteThis(body) {
  return body.replace(/\bthis\.([A-Za-z_$][\w$]*)(\s*\()?/g, (_m, id, call) =>
    call ? `deps.svc.${id}${call}` : `deps.${id}`,
  );
}

/** Strips the common leading margin of every line after the first (the `{` line carries none). */
export function dedent(body) {
  const lines = body.split("\n");
  const rest = lines.slice(1).filter((l) => l.trim());
  const margin = rest.length ? Math.min(...rest.map((l) => l.match(/^ */)[0].length)) : 0;
  return [
    lines[0],
    ...lines.slice(1).map((l) => l.slice(Math.min(margin, l.match(/^ */)[0].length))),
  ].join("\n");
}

const reflowed = (s) => s.replace(/,(\s*[)\]}])/g, "$1").replace(/\s+/g, "");

export function counts(body) {
  return {
    tx: (body.match(/\btx\./g) ?? []).length,
    prisma: (body.match(/\bprisma\b/g) ?? []).length,
  };
}

/** The first line where `a` and `b` differ, for the report. */
function firstDiff(a, b) {
  const al = a.split("\n");
  const bl = b.split("\n");
  for (let i = 0; i < Math.max(al.length, bl.length); i++) {
    if (al[i] !== bl[i])
      return { line: i + 1, expected: al[i] ?? "<end>", actual: bl[i] ?? "<end>" };
  }
  return null;
}

/** Compares the named (or common) functions. Returns { ok, rows }. */
export function checkMove({
  oldText,
  newText,
  oldName = "old.ts",
  newName = "new.ts",
  methods,
  reflow = false,
}) {
  const oldBodies = functionBodies(oldName, oldText);
  const newBodies = functionBodies(newName, newText);
  const names = methods?.length ? methods : [...oldBodies.keys()].filter((n) => newBodies.has(n));
  const rows = [];
  for (const name of names) {
    const o = oldBodies.get(name);
    const n = newBodies.get(name);
    if (o === undefined || n === undefined) {
      rows.push({ name, ok: false, why: o === undefined ? "missing in old" : "missing in new" });
      continue;
    }
    const expected = dedent(rewriteThis(o));
    const actual = dedent(n);
    const same = reflow ? reflowed(expected) === reflowed(actual) : expected === actual;
    rows.push({
      name,
      ok: same,
      why: same
        ? reflow && expected !== actual
          ? "verbatim (reflowed)"
          : "verbatim"
        : "body differs",
      diff: same ? null : firstDiff(expected, actual),
      old: counts(o),
      new: counts(n),
    });
  }
  if (!rows.length) return { ok: false, rows, why: "no function is named on both sides" };
  return { ok: rows.every((r) => r.ok), rows };
}

function parseArgs(argv) {
  const o = { methods: [], reflow: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--old") o.old = argv[++i];
    else if (a === "--new") o.new = argv[++i];
    else if (a === "--methods") o.methods = (argv[++i] ?? "").split(",").filter(Boolean);
    else if (a === "--reflow") o.reflow = true;
    else if (a === "--json") o.json = true;
    else throw new Error(`unknown argument ${JSON.stringify(a)}`);
  }
  if (!o.old || !o.new) throw new Error("--old and --new are required");
  return o;
}

export function main(
  argv = process.argv.slice(2),
  { log = console.log, err = console.error } = {},
) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    err(`verbatim-move-check: ${e.message}`);
    err("usage: --old <[ref:]file> --new <[ref:]file> [--methods a,b] [--reflow] [--json]");
    return 2;
  }
  const res = checkMove({
    oldText: readSource(o.old),
    newText: readSource(o.new),
    oldName: o.old,
    newName: o.new,
    methods: o.methods,
    reflow: o.reflow,
  });
  if (o.json) log(JSON.stringify(res, null, 2));
  else {
    log("method | tx. old/new | prisma old/new | result");
    for (const r of res.rows) {
      const c = r.old ? `${r.old.tx}/${r.new.tx} | ${r.old.prisma}/${r.new.prisma}` : "- | -";
      log(`${r.name} | ${c} | ${r.ok ? "OK" : "FAIL"} ${r.why}`);
      if (r.diff)
        log(
          `  line ${r.diff.line}\n    expected: ${r.diff.expected}\n    actual:   ${r.diff.actual}`,
        );
    }
    if (res.why) log(`FAIL ${res.why}`);
    log(res.ok ? `verbatim: ${res.rows.length} method(s)` : "NOT verbatim");
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
