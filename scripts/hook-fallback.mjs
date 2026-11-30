#!/usr/bin/env node
// Commit hooks in a tree with no packages (R2-B, row 3 of OPPORTUNITIES-2026-11-30). A builder tree without
// node_modules could not commit: .husky/pre-commit runs lint-staged (prettier) and .husky/commit-msg runs commitlint,
// and neither resolves there. The hooks now ask this script whether the tool is installed and, when it is not, run a
// dependency-free check instead. The hook still runs and still refuses a bad message: this is not --no-verify. Only
// the format step is dropped in that path, and CI runs `prettier --check` on the changed files.
//
//   node scripts/hook-fallback.mjs has <lint-staged|commitlint>   exit 0 when the tool resolves from the repo root
//   node scripts/hook-fallback.mjs commit-msg <file>              header check; exit 1 and the reasons when bad
//
// The allowed types and the subject limit are read from commitlint.config.js, so the fallback and commitlint cannot
// drift. Rules: the conventional header `type(scope)!: subject`, type from the config's type-enum, a subject, the
// config's subject-max-length, header at most 100 (config-conventional), no full stop at the end. It never refuses a
// header commitlint accepts: subject case is not checked, and git's own merge/revert/fixup titles pass, as in
// commitlint's default ignores. commitlint does not check the Bookkeeping-Follow-Up trailer (the stop hook's Gate 2
// does), so neither does this.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The packages each hook needs; all must resolve from the repo root. */
export const TOOLS = Object.freeze({
  "lint-staged": ["lint-staged/package.json", "prettier/package.json"],
  commitlint: ["@commitlint/cli/package.json", "@commitlint/config-conventional/package.json"],
});

/** True when every package `tool` needs resolves from `root` (its node_modules or a parent's). */
export function hasTool(tool, root = ROOT) {
  const pkgs = TOOLS[tool];
  if (!pkgs)
    throw new Error(
      `hook-fallback: unknown tool "${tool}" (want ${Object.keys(TOOLS).join(", ")})`,
    );
  const req = createRequire(join(root, "package.json"));
  try {
    for (const p of pkgs) req.resolve(p);
    return true;
  } catch {
    return false;
  }
}

/** { types, subjectMax } from commitlint.config.js; the conventional defaults if it cannot be read. */
export function loadRules(root = ROOT) {
  const rules = { types: null, subjectMax: null, headerMax: 100 };
  try {
    const cfg = createRequire(join(root, "package.json"))(join(root, "commitlint.config.js"));
    const te = cfg?.rules?.["type-enum"];
    if (Array.isArray(te?.[2]) && te[2].length) rules.types = te[2];
    const sm = cfg?.rules?.["subject-max-length"];
    if (sm?.[0] === 2 && Number.isInteger(sm[2])) rules.subjectMax = sm[2];
    const hm = cfg?.rules?.["header-max-length"];
    if (hm?.[0] === 2 && Number.isInteger(hm[2])) rules.headerMax = hm[2];
  } catch {
    /* fall through to the defaults below */
  }
  rules.types ??= [
    "build",
    "chore",
    "ci",
    "docs",
    "feat",
    "fix",
    "perf",
    "refactor",
    "revert",
    "style",
    "test",
  ];
  return rules;
}

// Git's own titles, which commitlint ignores by default (@commitlint/is-ignored).
const IGNORED = [
  /^Merge pull request /,
  /^Merge (branch|tag|remote-tracking branch) /,
  /^Merge .+ into .+/,
  /^Merged .+ (in|into) .+/,
  /^(R|r)evert ".*"/,
  /^(amend|fixup|squash)! /,
  /^Automatic merge/,
  /^Auto-merged .+ into .+/,
];

const HEADER_RE = /^([a-z]+)(\([^()\r\n]+\))?(!)?: (.*)$/;

/** Pure. The header (first non-comment, non-blank line) of a raw commit message. */
export function headerOf(text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith("#")) continue;
    if (line.trim()) return line.trimEnd();
  }
  return "";
}

/** Pure. [] when the header passes; otherwise one reason per broken rule. */
export function checkMessage(text, rules = loadRules()) {
  const header = headerOf(text);
  if (!header) return ["the message is empty"];
  if (IGNORED.some((re) => re.test(header))) return [];
  const m = HEADER_RE.exec(header);
  if (!m)
    return [
      `header "${header}" is not "type(scope): subject" (Conventional Commits; types: ${rules.types.join(", ")})`,
    ];
  const [, type, , , subject] = m;
  const out = [];
  if (!rules.types.includes(type))
    out.push(`type "${type}" is not one of: ${rules.types.join(", ")}`);
  if (!subject.trim()) out.push("the subject is empty");
  if (rules.subjectMax && subject.length > rules.subjectMax)
    out.push(`the subject is ${subject.length} characters; the limit is ${rules.subjectMax}`);
  if (header.length > rules.headerMax)
    out.push(`the header is ${header.length} characters; the limit is ${rules.headerMax}`);
  if (/\.$/.test(subject)) out.push("the subject ends with a full stop");
  return out;
}

export const FALLBACK_LINE = {
  "commit-msg":
    "commit-msg: commitlint is not installed in this tree (no node_modules): the dependency-free header check ran instead.",
  "pre-commit":
    "pre-commit: lint-staged/prettier are not installed in this tree (no node_modules): fallback ran (file-size check only); CI runs the format check.",
};

function main(argv) {
  const [cmd, arg] = argv;
  if (cmd === "has") return hasTool(arg) ? 0 : 1;
  if (cmd === "notice") {
    console.log(FALLBACK_LINE[arg] ?? `hook-fallback: fallback ran for ${arg}.`);
    return 0;
  }
  if (cmd === "commit-msg") {
    if (!arg) {
      console.error("hook-fallback: commit-msg needs the message file.");
      return 2;
    }
    console.log(FALLBACK_LINE["commit-msg"]);
    const problems = checkMessage(readFileSync(arg, "utf8"));
    if (!problems.length) return 0;
    console.error("commit-msg: refused.");
    for (const p of problems) console.error(`  - ${p}`);
    console.error('  Example: "fix(orders): keep the sale date when a draft is copied"');
    return 1;
  }
  console.error(
    "usage: node scripts/hook-fallback.mjs has <tool> | notice <hook> | commit-msg <file>",
  );
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main(process.argv.slice(2)));
