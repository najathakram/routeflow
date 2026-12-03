#!/usr/bin/env node
// code-map-gen.mjs: the MECHANICAL half of the code map, rebuilt from source with no LLM (2026-12-01).
//
//   node scripts/code-map-gen.mjs [--rev <git rev>] [--write | --check] [--quiet]
//
// Writes .claude/code-map/generated/: one file per module (api: apps/api/src/<module>; web and mobile:
// <top dir>/<next dir>; packages: <package>) listing every source file and its exported symbols with
// parameter names, class public methods, and Nest routes. Plus generated/README.md (the module table)
// and generated/NEEDS-PROSE.md (modules no hand-written map file mentions yet: a person or the code-map
// skill adds a sentence). It also stamps its own _meta.json block, generated{sha, generatedAt, ...}.
// The hand-written map (INDEX.md, <area>.md, <area>/*.md, CHANGELOG) and the hand fields of _meta.json
// (mappedSha = hand notes reviewed to here, set only by validate-code-map --stamp) are never touched.
// Deterministic: same source -> same bytes (sorted, no clock in the generated/ files).
//
// --rev reads files from git objects (the fleet job passes origin/master, no checkout needed); without it
// the working tree is read. --write writes into the working tree; --check exits 1 when generated/ is out
// of date. Default prints a summary.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { stripCommentsAndStrings } = createRequire(import.meta.url)("./lib/graph-core.cjs");

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MAP_DIR = ".claude/code-map";
export const GEN_DIR = `${MAP_DIR}/generated`;
export const PART_MAX_BYTES = 90_000; // the validator's AREA SIZE cap is 100,000 per .md
/** area -> root dir and how many path segments under it name a module. */
export const AREAS = [
  { area: "api", root: "apps/api/src", depth: 1 },
  { area: "web", root: "apps/web", depth: 2, only: ["app", "lib", "components", "hooks", "src"] },
  {
    area: "mobile",
    root: "apps/mobile",
    depth: 2,
    only: ["app", "lib", "components", "hooks", "src"],
  },
  { area: "packages", root: "packages", depth: 1 },
];
const CODE_RE = /\.(?:[cm]?[jt]sx?)$/;
const SKIP_RE =
  /(?:\.|-)(?:spec|test|stories)\.[cm]?[jt]sx?$|\.d\.ts$|(?:^|\/)(?:__tests__|__mocks__|__fixtures__|e2e|testing|fixtures|test-support|node_modules|dist|\.next|public|ios|android)\//;

// ---- source selection ------------------------------------------------------------------------

/** repo path -> {area, module} or null when the generator does not index it. */
export function classify(file) {
  for (const a of AREAS) {
    if (!file.startsWith(`${a.root}/`)) continue;
    if (!CODE_RE.test(file) || SKIP_RE.test(file)) return null;
    const rel = file.slice(a.root.length + 1).split("/");
    if (a.only && !a.only.includes(rel[0])) return null;
    const dirs = rel.slice(0, -1);
    const module = dirs.length ? dirs.slice(0, a.depth).join("/") : "_root";
    return { area: a.area, module };
  }
  return null;
}

export const slugOf = (module) =>
  module
    .replace(/[()[\]]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "_root";

// ---- extraction ------------------------------------------------------------------------------

const OPEN = { "(": ")", "[": "]", "{": "}" };

/** Index of the bracket closing the one at `i` (masked text: no strings or comments to fool it). */
function closeOf(m, i) {
  const stack = [];
  for (let j = i; j < m.length; j++) {
    const c = m[j];
    if (OPEN[c]) stack.push(OPEN[c]);
    else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return j;
    }
  }
  return -1;
}

/** Split on top-level commas (depth over () [] {} and <>). */
function splitTop(text) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const c of text) {
    if ("([{<".includes(c)) depth++;
    else if (")]}>".includes(c)) depth = Math.max(0, depth - 1);
    if (c === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** "(@Param() id: string, { a, b }: X, ...rest)" inner text -> "id, {…}, ...rest". */
export function paramNames(inner) {
  return splitTop(inner)
    .map((p) => {
      let t = p
        .replace(/@[\w$.]+\s*(?:\([^)]*\))?/g, " ")
        .replace(/\b(?:public|private|protected|readonly|override)\s+/g, "")
        .trim();
      if (!t) return null;
      if (t.startsWith("{")) return "{…}";
      if (t.startsWith("[")) return "[…]";
      const m = /^(\.\.\.)?([\w$]+)(\?)?/.exec(t);
      return m ? `${m[1] || ""}${m[2]}${m[3] || ""}` : null;
    })
    .filter(Boolean)
    .join(", ");
}

const KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "return",
  "catch",
  "function",
  "constructor",
  "super",
  "new",
  "await",
]);
const ROUTE_RE = /@(Get|Post|Put|Patch|Delete|All|Head|Options)\(\s*(?:['"`]([^'"`]*)['"`])?/;
const joinRoute = (prefix, p) =>
  `/${[prefix, p]
    .filter((x) => x && x.trim())
    .map((x) => x.trim().replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/")}`;

/** Public methods (and Nest routes) of the class whose body is m[open..close]. */
function classMembers(src, m, open, close, prefix) {
  // depth-1 view of the body: deeper text blanked, newlines kept
  let depth = 0;
  let view = "";
  for (let j = open; j <= close; j++) {
    const c = m[j];
    if (c === "{") depth++;
    const at1 = depth === 1 && c !== "{" && c !== "}";
    view += at1 || c === "\n" ? (at1 ? c : "\n") : " ";
    if (c === "}") depth--;
  }
  const methods = [];
  const routes = [];
  // a method head starts its line (decorators sit on the lines above it, read back from the source)
  const re =
    /^[ \t]*((?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)[ \t]+)*)\*?([\w$]+)[ \t]*(?:<[^(\n]*>)?[ \t]*\(/gm;
  let lastEnd = open + 1;
  let r;
  while ((r = re.exec(view))) {
    const name = r[2];
    const mods = r[1] || "";
    const headAt = open + r.index;
    const parenAt = open + r.index + r[0].length - 1;
    const end = closeOf(m, parenAt);
    if (end < 0) continue;
    // a real method: `) {`, `): Type {` or an overload / abstract `;` follows its parameter list
    const tail = /^\s*(?::[^;{]*?)?([{;])/.exec(m.slice(end + 1, end + 400));
    if (!tail) continue;
    // decorators = the source between the previous member's end and this head
    const decoSrc = src.slice(lastEnd, headAt);
    const bodyAt = end + 1 + tail[0].length - 1;
    lastEnd = tail[1] === "{" ? closeOf(m, bodyAt) + 1 || end + 1 : bodyAt + 1;
    if (KEYWORDS.has(name) || /\b(?:private|protected)\b/.test(mods)) continue;
    methods.push(
      `${/\bstatic\b/.test(mods) ? "static " : ""}${name}(${paramNames(m.slice(parenAt + 1, end))})`,
    );
    const all = [...decoSrc.matchAll(new RegExp(ROUTE_RE.source, "g"))];
    const rm = all.length ? all[all.length - 1] : null;
    if (rm && prefix !== null)
      routes.push(`${rm[1].toUpperCase()} ${joinRoute(prefix, rm[2] || "")} ${name}`);
  }
  return { methods, routes };
}

/**
 * One source file -> {exports: string[], routes: string[]}. Regex over comment/string-masked text, so a
 * commented-out export or an "export" inside a string never shows up.
 */
export function extractExports(src) {
  const text = String(src || "").replace(/\r\n/g, "\n");
  const m = stripCommentsAndStrings(text);
  const exports = [];
  const routes = [];
  const re = /(^|[\s;}])export\s+/g;
  let r;
  while ((r = re.exec(m))) {
    let p = r.index + r[0].length;
    const rest = () => m.slice(p);
    const take = (rx) => {
      const x = rx.exec(rest());
      if (x) p += x[0].length;
      return x;
    };
    const isDefault = !!take(/^default\s+/);
    take(/^(?:declare\s+)?/);
    let x;
    if ((x = take(/^(?:abstract\s+)?class\s+([\w$]+)?/))) {
      const name = x[1] || "default";
      const open = m.indexOf("{", p);
      const close = open < 0 ? -1 : closeOf(m, open);
      if (close < 0) {
        exports.push(name);
        continue;
      }
      const before = text.slice(Math.max(0, r.index - 400), r.index);
      const ctl =
        /@Controller\(\s*(?:\{[^}]*?path:\s*)?(?:['"`]([^'"`]*)['"`])?[^)]*\)\s*(?:@[\s\S]*?)?$/.exec(
          before,
        );
      const { methods, routes: rs } = classMembers(text, m, open, close, ctl ? ctl[1] || "" : null);
      exports.push(methods.length ? `${name}{${methods.join(", ")}}` : name);
      routes.push(...rs);
      re.lastIndex = close;
    } else if ((x = take(/^(?:async\s+)?function\s*\*?\s*([\w$]+)?\s*(?:<[^(]*>)?\s*/))) {
      const open = m[p] === "(" ? p : -1;
      const close = open < 0 ? -1 : closeOf(m, open);
      exports.push(
        `${x[1] || "default"}(${close > 0 ? paramNames(m.slice(open + 1, close)) : ""})`,
      );
    } else if ((x = take(/^(?:const|let|var)\s+([\w$]+)\s*(?::[^=]*)?=\s*/))) {
      const arrow = /^(?:async\s+)?(?:<[^(]*>\s*)?\(/.exec(rest());
      const fn = /^(?:async\s+)?function\b[^(]*\(/.exec(rest());
      const one = /^(?:async\s+)?([\w$]+)\s*=>/.exec(rest());
      if (arrow || fn) {
        const open = p + (arrow || fn)[0].length - 1;
        const close = closeOf(m, open);
        const after = close > 0 ? m.slice(close + 1, close + 200) : "";
        if (fn || /^\s*(?::[^=]*?)?=>/.test(after))
          exports.push(`${x[1]}(${close > 0 ? paramNames(m.slice(open + 1, close)) : ""})`);
        else exports.push(x[1]);
      } else if (one) exports.push(`${x[1]}(${one[1]})`);
      else exports.push(x[1]);
    } else if ((x = take(/^(?:const\s+)?(interface|type|enum)\s+([\w$]+)/))) {
      exports.push(`${x[1]} ${x[2]}`);
    } else if ((x = take(/^(?:type\s+)?\{([^}]*)\}/))) {
      const names = x[1]
        .split(",")
        .map((s) => s.trim().replace(/^type\s+/, ""))
        .filter(Boolean)
        .map((s) => (/\sas\s/.test(s) ? s.split(/\s+as\s+/)[1] : s));
      // the module specifier is a string, blanked in the mask: read it from the source
      const from = /^\s*from\s*['"`]([^'"`]+)/.exec(text.slice(p, p + 300));
      if (names.length) exports.push(`{${names.join(", ")}}${from ? ` from ${from[1]}` : ""}`);
    } else if ((x = take(/^\*\s*(?:as\s+([\w$]+)\s*)?(?=from\b)/))) {
      const from = /^\s*from\s*['"`]([^'"`]+)/.exec(text.slice(p, p + 300));
      exports.push(`${x[1] ? `${x[1]} = ` : ""}* from ${from ? from[1] : "?"}`);
    } else if (isDefault) {
      const id = /^([\w$]+)\s*;?\s*$/m.exec(rest().split("\n")[0]);
      exports.push(id ? `default ${id[1]}` : "default");
    }
  }
  const clean = (s) => s.replace(/`/g, "").replace(/\s+/g, " ").trim();
  return { exports: [...new Set(exports.map(clean))], routes: routes.map(clean) };
}

// ---- rendering -------------------------------------------------------------------------------

const code = (s) => `\`${s}\``;

function fileLine(file, info) {
  const head = `- ${code(file)}${info.exports.length ? `: ${info.exports.map(code).join(", ")}` : ""}`;
  return info.routes.length ? `${head}\n  - routes: ${info.routes.map(code).join(", ")}` : head;
}

/** Split lines into parts of at most `max` bytes (each part gets the header). */
function partition(header, lines, max) {
  const parts = [];
  let cur = [];
  let size = Buffer.byteLength(header);
  for (const l of lines) {
    const b = Buffer.byteLength(l) + 1;
    if (cur.length && size + b > max) {
      parts.push(cur);
      cur = [];
      size = Buffer.byteLength(header);
    }
    cur.push(l);
    size += b;
  }
  if (cur.length || !parts.length) parts.push(cur);
  return parts;
}

/**
 * The pure generator. files: Map<repoPath, text> (every tracked file the caller read); handDocs: Map of the
 * hand-written map files (path -> text). Returns {outputs: Map<path, text>, stats}.
 */
export function generate({ files, handDocs = new Map(), sha }) {
  const modules = new Map(); // "area/module" -> {area, module, lines}
  for (const file of [...files.keys()].sort()) {
    const c = classify(file);
    if (!c) continue;
    const key = `${c.area}\u0000${c.module}`;
    if (!modules.has(key)) modules.set(key, { ...c, entries: [] });
    modules.get(key).entries.push(fileLine(file, extractExports(files.get(file))));
  }
  const outputs = new Map();
  const table = [];
  const hand = [...handDocs.entries()]
    .filter(([p]) => !p.startsWith(`${GEN_DIR}/`))
    .map(([, t]) => t)
    .join("\n");
  const needsProse = [];
  let fileCount = 0;
  const sorted = [...modules.values()].sort(
    (a, b) =>
      AREAS.findIndex((x) => x.area === a.area) - AREAS.findIndex((x) => x.area === b.area) ||
      a.module.localeCompare(b.module),
  );
  for (const mod of sorted) {
    const area = AREAS.find((a) => a.area === mod.area);
    const dir = mod.module === "_root" ? area.root : `${area.root}/${mod.module}`;
    // path first, area after: `# api: <path>` matched gitleaks generic-api-key (keyword, colon, then a
    // high-entropy value) and turned the required secrets-scan red on auto PR #4765
    const header = `# ${code(`${dir}/`)} (${mod.area})\n\n> GENERATED by scripts/code-map-gen.mjs from the source: do not edit by hand. Exports, public methods (parameter names) and routes.\n`;
    const parts = partition(header, mod.entries, PART_MAX_BYTES);
    const slug = slugOf(mod.module);
    const links = [];
    parts.forEach((lines, i) => {
      const name = `${GEN_DIR}/${mod.area}/${slug}${i ? `-${i + 1}` : ""}.md`;
      outputs.set(name, `${header}\n${lines.join("\n")}\n`);
      links.push(`[${i ? `part ${i + 1}` : slug}](${name.slice(GEN_DIR.length + 1)})`);
    });
    fileCount += mod.entries.length;
    table.push(
      `- ${mod.area} ${code(`${dir}/`)}: ${mod.entries.length} files, ${links.join(", ")}`,
    );
    const needle = mod.area === "api" ? `src/${mod.module}/` : `${mod.module}/`;
    if (mod.module !== "_root" && !hand.includes(needle) && !hand.includes(`${dir}/`))
      needsProse.push(`- ${mod.area} ${code(`${dir}/`)} (${mod.entries.length} files)`);
  }
  outputs.set(
    `${GEN_DIR}/README.md`,
    [
      "# Generated symbol index",
      "",
      "> GENERATED by `scripts/code-map-gen.mjs` (fleet job `code-map-refresh`): do not edit by hand.",
      "> One file per module: every source file with its exports, public methods and routes. Use it to find",
      "> the file before opening anything; the hand-written area files explain WHY. Source sha: `_meta.json` `generated.sha`.",
      "",
      `${fileCount} files in ${sorted.length} modules.`,
      "",
      ...table,
      "",
    ].join("\n"),
  );
  outputs.set(
    `${GEN_DIR}/NEEDS-PROSE.md`,
    [
      "# Modules with no hand-written sentence yet",
      "",
      "> GENERATED: modules no hand-written map file mentions. Add one sentence to the owning area file",
      "> (the code-map skill), and the module drops off this list on the next refresh.",
      "",
      ...(needsProse.length ? needsProse : ["None."]),
      "",
    ].join("\n"),
  );
  return {
    outputs,
    stats: {
      sha,
      files: fileCount,
      modules: sorted.length,
      parts: outputs.size - 2,
      bytes: [...outputs.values()].reduce((n, t) => n + Buffer.byteLength(t), 0),
      needsProse: needsProse.length,
    },
  };
}

/**
 * _meta.json text with the generator's own `generated` block set; every other field kept as it is.
 * Never writes mappedSha: it means "hand notes reviewed to here", and the STALE gate in
 * validate-code-map.mjs trusts it, so only a hand landing (`--stamp`) may move it.
 */
export function stampMeta(metaText, { sha, stats, now }) {
  let meta = {};
  try {
    meta = JSON.parse(metaText);
  } catch {
    // a broken _meta.json is rebuilt with the generator's block only
  }
  meta.generated = {
    sha: sha.slice(0, 10),
    generatedAt: now,
    files: stats.files,
    modules: stats.modules,
    parts: stats.parts,
    needsProse: stats.needsProse,
  };
  return `${JSON.stringify(meta, null, 2)}\n`;
}

// ---- I/O -------------------------------------------------------------------------------------

const git = (args, opts = {}) =>
  execFileSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...opts,
  });

/** Wanted paths -> Map<path, text>, from git objects at `rev` (one cat-file --batch) or the working tree. */
export function readSources({ rev = null, cwd = REPO_ROOT } = {}) {
  const roots = [...AREAS.map((a) => a.root), MAP_DIR];
  const list = rev
    ? git(["ls-tree", "-r", "--name-only", "-z", rev, "--", ...roots], { cwd })
    : git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...roots], {
        cwd,
      });
  const paths = list
    .split("\0")
    .filter(Boolean)
    .filter(
      (p) =>
        classify(p) ||
        (p.startsWith(`${MAP_DIR}/`) && p.endsWith(".md")) ||
        p === `${MAP_DIR}/_meta.json`,
    );
  const files = new Map();
  const handDocs = new Map();
  let meta = null;
  const put = (p, t) => {
    if (p === `${MAP_DIR}/_meta.json`) meta = t;
    else if (p.startsWith(`${MAP_DIR}/`)) handDocs.set(p, t);
    else files.set(p, t);
  };
  if (rev) {
    const r = spawnSync("git", ["cat-file", "--batch"], {
      cwd,
      input: paths.map((p) => `${rev}:${p}`).join("\n") + "\n",
      maxBuffer: 1024 * 1024 * 1024,
    });
    if (r.status !== 0) throw new Error(`git cat-file failed: ${String(r.stderr).trim()}`);
    const buf = r.stdout;
    let at = 0;
    for (const p of paths) {
      const nl = buf.indexOf(10, at);
      const head = buf.slice(at, nl).toString("utf8");
      const size = Number(head.split(" ")[2]);
      if (!Number.isFinite(size)) throw new Error(`git cat-file: unexpected header ${head}`);
      put(p, buf.slice(nl + 1, nl + 1 + size).toString("utf8"));
      at = nl + 1 + size + 1;
    }
  } else {
    for (const p of paths) {
      try {
        put(p, fs.readFileSync(path.join(cwd, p), "utf8"));
      } catch {
        // deleted in the working tree but still tracked: skip
      }
    }
  }
  return { files, handDocs, meta };
}

/** Everything the generator owns: generated/** plus the stamped _meta.json. */
export function buildAll({ rev = null, cwd = REPO_ROOT, now = new Date().toISOString() } = {}) {
  const sha = git(["rev-parse", rev || "HEAD"], { cwd }).trim();
  const { files, handDocs, meta } = readSources({ rev, cwd });
  const { outputs, stats } = generate({ files, handDocs, sha });
  const current = [...handDocs.entries()].filter(([p]) => p.startsWith(`${GEN_DIR}/`));
  const stale = current.filter(([p]) => !outputs.has(p)).map(([p]) => p);
  const changed =
    stale.length > 0 || [...outputs.entries()].some(([p, t]) => handDocs.get(p) !== t);
  return { sha, outputs, stats, meta: meta ?? "{}", stale, changed, now };
}

function main(argv) {
  const has = (f) => argv.includes(f);
  const revAt = argv.indexOf("--rev");
  const rev = revAt >= 0 ? argv[revAt + 1] : null;
  const b = buildAll({ rev });
  const say = (s) => has("--quiet") || console.log(s);
  say(
    `code-map-gen @ ${b.sha.slice(0, 10)}: ${b.stats.files} files, ${b.stats.modules} modules, ${b.stats.parts} parts, ${(b.stats.bytes / 1024).toFixed(0)} KB, ${b.stats.needsProse} modules need prose; generated/ ${b.changed ? "CHANGED" : "up to date"}`,
  );
  if (has("--check")) return b.changed ? 1 : 0;
  if (has("--write")) {
    for (const p of b.stale) fs.rmSync(path.join(REPO_ROOT, p), { force: true });
    for (const [p, t] of b.outputs) {
      fs.mkdirSync(path.dirname(path.join(REPO_ROOT, p)), { recursive: true });
      fs.writeFileSync(path.join(REPO_ROOT, p), t);
    }
    if (b.changed)
      fs.writeFileSync(
        path.join(REPO_ROOT, MAP_DIR, "_meta.json"),
        stampMeta(b.meta, { sha: b.sha, stats: b.stats, now: b.now }),
      );
    say(`wrote ${b.outputs.size} files${b.stale.length ? `, removed ${b.stale.length}` : ""}`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
