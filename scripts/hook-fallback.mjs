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
// The types and the subject/header/footer limits are read from commitlint.config.js. The rest copies what
// commitlint 19.8.1 with config-conventional does (its parser, default ignores and every error-level rule this repo
// runs), and scripts/hook-fallback.test.mjs runs one message list through both and asserts the same verdict. Warning
// rules (body/footer leading blank) are not errors there either. commitlint does not check the Bookkeeping-Follow-Up
// trailer (the stop hook's Gate 2 does), so neither does this.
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

/**
 * This repo's commitlint.config.js, or null when it cannot be read. The path is a LITERAL on purpose: the row-195
 * guard spec (apps/api/src/common/scripts-live-target-guard.spec.ts) treats any computed require as a possible DB
 * client, and this file loads none.
 */
export function readCommitlintConfig() {
  try {
    return createRequire(import.meta.url)("../commitlint.config.js");
  } catch {
    return null;
  }
}

/** { types, subjectMax, headerMax, footerMax } from a commitlint config; the conventional defaults where unset. */
export function loadRules(cfg = readCommitlintConfig()) {
  const rules = { types: null, subjectMax: null, headerMax: 100, footerMax: 100 };
  try {
    const te = cfg?.rules?.["type-enum"];
    if (Array.isArray(te?.[2]) && te[2].length) rules.types = te[2];
    const sm = cfg?.rules?.["subject-max-length"];
    if (sm?.[0] === 2 && Number.isInteger(sm[2])) rules.subjectMax = sm[2];
    const hm = cfg?.rules?.["header-max-length"];
    if (hm?.[0] === 2 && Number.isInteger(hm[2])) rules.headerMax = hm[2];
    const fm = cfg?.rules?.["footer-max-line-length"];
    if (fm?.[0] === 2 && Number.isInteger(fm[2])) rules.footerMax = fm[2];
    if (fm?.[0] === 0) rules.footerMax = Infinity;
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

// commitlint's default ignores (@commitlint/is-ignored 19.8.1 defaults.js), tested on the WHOLE message as it does.
const IGNORED = [
  /^((Merge pull request)|(Merge (.*?) into (.*?)|(Merge branch (.*?)))(?:\r?\n)*$)/m,
  /^(Merge tag (.*?))(?:\r?\n)*$/m,
  /^(R|r)evert (.*)/,
  /^(R|r)eapply (.*)/,
  /^(amend|fixup|squash)!/,
  /^(Merged (.*?)(in|into) (.*)|Merged PR (.*): (.*))/,
  /^Merge remote-tracking branch(\s*)(.*)/,
  /^Automatic merge(.*)/,
  /^Auto-merged (.*?) into (.*)/,
];
// is-ignored's isSemver: a first line that is a version (after an optional `chore(scope):`).
const SEMVER_RE = /^[v=]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const isSemverTitle = (text) =>
  SEMVER_RE.test(
    text
      .split("\n")[0]
      .replace(/^chore(\([^)]+\))?:/, "")
      .trim(),
  );

export const isIgnored = (text) => IGNORED.some((re) => re.test(text)) || isSemverTitle(text);

// The parser commitlint uses (conventional-changelog-conventionalcommits 7 options over
// conventional-commits-parser 5), reduced to the parts the rules read.
const HEADER_RE = /^(\w*)(?:\((.*)\))?!?: (.*)$/;
const SCISSOR = "# ------------------------ >8 ------------------------";
const NOTES_RE = /^[\s|*]*(BREAKING CHANGE|BREAKING-CHANGE)[:\s]+(.*)/i;
// No reference actions in the preset, so ANY line holding an issue reference (`#12`, `#abc1`) starts the footer.
const REFERENCE_RE = /#[\w-]*\d/;

function trimOffNewlines(s) {
  const first = s.search(/[^\r\n]/);
  if (first === -1) return "";
  let last = s.length - 1;
  while (s[last] === "\r" || s[last] === "\n") last--;
  return s.slice(first, last + 1);
}

/**
 * Pure. { header, type, subject, footer: [lines] }, null for a message with no lines (commitlint skips it), or
 * { blank: true } for a whitespace-only message (commitlint's parser throws on it). Comment lines are dropped as the
 * hook's `commitlint --edit` does (core.commentChar "#"), and so is everything below git's scissors line.
 */
export function parseMessage(text) {
  const raw = String(text);
  if (raw === "") return null;
  if (!raw.trim()) return { blank: true };
  let lines = trimOffNewlines(raw).split(/\r?\n/);
  const cut = lines.indexOf(SCISSOR);
  if (cut !== -1) lines = lines.slice(0, cut);
  lines = lines.filter((l) => l.charAt(0) !== "#" && !/^\s*gpg:/.test(l));
  if (!lines.length) return null;
  const header = lines.shift();
  const m = HEADER_RE.exec(header);
  const footer = [];
  for (const line of lines)
    if (footer.length || NOTES_RE.test(line) || REFERENCE_RE.test(line)) footer.push(line);
  return { header, type: m?.[1] || null, subject: m?.[3] || null, footer };
}

/** Pure. Commitlint's subject-case "never sentence/start/pascal/upper-case" (@commitlint/ensure case.js). */
export function badSubjectCase(subject) {
  if (typeof subject !== "string" || !/^[\p{Ll}\p{Lu}\p{Lt}]/iu.test(subject)) return false;
  const input = subject.replace(/`.*?`|".*?"|'.*?'/g, "").trim();
  if (!input) return true;
  // The first letter survives the quote strip. With it upper case, upperFirst(input) === input (sentence-case); with
  // it lower case no listed case can equal the input (each one upper-cases the first letter).
  const first = String.fromCodePoint(input.codePointAt(0));
  return first.toUpperCase() === first;
}

/**
 * Pure. [] when commitlint (19.8.1, this repo's config) would accept the message; otherwise one reason per broken
 * rule. Rules: header-trim, type-empty, type-case, type-enum, subject-empty, subject-case, subject-max-length,
 * header-max-length, subject-full-stop, footer-max-line-length. Pinned against real commitlint in the test.
 */
export function checkMessage(text, rules = loadRules()) {
  if (isIgnored(String(text))) return [];
  const p = parseMessage(text);
  if (p === null) return []; // empty: commitlint skips it, and git itself aborts an empty message
  if (p.blank) return ["the message is only whitespace"];
  const { header, type, subject, footer } = p;
  const out = [];
  if (header && header !== header.trim())
    out.push(`the header "${header}" starts or ends with whitespace`);
  if (!type)
    out.push(
      `header "${header}" is not "type(scope): subject" (Conventional Commits; types: ${rules.types.join(", ")})`,
    );
  else {
    if (!/^\d/.test(type) && type.toLowerCase() !== type)
      out.push(`type "${type}" must be lower case`);
    if (!rules.types.includes(type))
      out.push(`type "${type}" is not one of: ${rules.types.join(", ")}`);
  }
  if (!subject) out.push("the subject is empty");
  else {
    if (badSubjectCase(subject))
      out.push(
        `the subject "${subject}" must start with a lower-case letter (no sentence/start/pascal/upper case)`,
      );
    if (rules.subjectMax && subject.length > rules.subjectMax)
      out.push(`the subject is ${subject.length} characters; the limit is ${rules.subjectMax}`);
  }
  if (header.length > rules.headerMax)
    out.push(`the header is ${header.length} characters; the limit is ${rules.headerMax}`);
  const colon = header.indexOf(":") || 0;
  const endsInColon = colon > 0 && colon === header.length - 1;
  if (!endsInColon && header.endsWith(".") && !header.endsWith("..."))
    out.push("the subject ends with a full stop");
  const long = footer.filter((l) => l.length > rules.footerMax);
  if (long.length)
    out.push(
      `${long.length} footer line(s) longer than ${rules.footerMax} characters (the footer starts at a BREAKING CHANGE line or a line with an issue reference like #12)`,
    );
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
