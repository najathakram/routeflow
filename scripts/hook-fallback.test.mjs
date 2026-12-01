// node --test scripts/hook-fallback.test.mjs  (R2-B row 3: commit hooks in a tree with no packages)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FALLBACK_LINE,
  badSubjectCase,
  checkMessage,
  hasTool,
  loadRules,
  parseMessage,
} from "./hook-fallback.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { scrubbedGitEnv } = createRequire(import.meta.url)("./lib/scrubbed-git-env.cjs");
const RULES = loadRules();

test("the rules come from commitlint.config.js (the 11 house types, subject limit 72)", () => {
  assert.deepEqual([...RULES.types].sort(), [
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
  ]);
  assert.equal(RULES.subjectMax, 72);
  assert.equal(RULES.headerMax, 100);
  assert.equal(RULES.footerMax, 100);
});

// One message list, two judges. `ok` is commitlint 19.8.1's verdict on this repo's config (the real-commitlint test
// below re-checks it whenever node_modules exists); the fallback must give the same verdict on every row.
const LONG = (n, ch = "y") => ch.repeat(n);
const PARITY = [
  // accepted
  ["chore: tidy the hook", true],
  ["fix(orders): keep the sale date when a draft is copied", true],
  ["feat(api)!: drop the v0 route", true],
  ["fix!: x", true],
  ["fix(): x", true],
  ["fix(a b): x", true],
  ["fix(A): x", true],
  ["fix: ok\n", true],
  ["\nfix: leading newline", true],
  ["fix: x\nno blank body line", true],
  ["chore(verify): list all failures\n\nBody line.\n\nBookkeeping-Follow-Up: pending\n", true],
  ["# a comment git adds\n\ndocs: say why\n", false], // header is the blank line under the comment
  [
    "docs: say why\n\n# Please enter the commit message\n# Lines starting with '#' are ignored",
    true,
  ],
  [`fix: x\n\n${LONG(150, "b")}\n\nBookkeeping-Follow-Up: pending`, true], // body length is off in this repo
  [`fix: x\n\nCo-Authored-By: ${LONG(120, "q")}`, true],
  ["fix: `Eslint` config", true],
  ['fix: "Quoted" start', true],
  ["fix: 2 things", true],
  ["fix: a `B` c", true],
  ["fix: ëlan", true],
  ["fix: iOS thing", true],
  ["fix: wait...", true],
  ["fix:  two spaces", true],
  ["Merge remote-tracking branch 'origin/master' into chore/x", true],
  ["Merge branch 'master' into chore/x", true],
  ["Merge pull request #12 from acme/x", true],
  ['Revert "feat: thing"', true],
  ["Reapply something", true],
  ["fixup! chore: tidy", true],
  ["squash! chore: tidy", true],
  ["chore: 1.2.3", true],
  ["v2.0.0", true],
  ["", true], // commitlint skips an empty message; git aborts it on its own
  ["# only a comment\n\n", true],
  // refused
  ["update stuff", false],
  ["Fix: capital type", false],
  ["FIX: x", false],
  ["feature: not a house type", false],
  ["wip: later", false],
  ["chore:no space", false],
  ["chore: ", false],
  ["chore: ends with a stop.", false],
  [`chore: ${LONG(73, "x")}`, false],
  [`chore(${LONG(60, "s")}): ${LONG(40, "x")}`, false],
  ["fix: Fix The Bug", false],
  ["fix: FIX BUG", false],
  ["fix: Sentence case subject", false],
  ["fix: Élan", false],
  ["chore(verify): CI runs every chain step", false],
  ["fix: trailing space ", false],
  [" fix: leading space", false],
  [`fix: x\n\nBREAKING CHANGE: ${LONG(120)}`, false],
  [`fix: x\n\nBREAKING-CHANGE: short\n${LONG(120, "w")}`, false],
  [`fix: x\n\nbody\n\nCloses #12 ${LONG(120, "z")}`, false],
  [`fix: x\n\nfixes #1\n${LONG(120, "v")}`, false],
  [`fix: x\n\nsee #4614 for the history\n\n${LONG(120, "u")}`, false], // any #<digits> line starts the footer
  ["   ", false],
];

test("the fallback gives commitlint's verdict on every parity row", () => {
  for (const [msg, ok] of PARITY) {
    const p = checkMessage(msg, RULES);
    assert.equal(p.length === 0, ok, `${JSON.stringify(msg)} -> ${p.join("; ") || "accepted"}`);
  }
});

// Runs real commitlint (lint + load, the CLI's --edit options: commentChar "#") over the messages, from the repo root.
const COMMITLINT_JUDGE = `
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const req = createRequire(join(process.cwd(), "package.json"));
const imp = async (p) => (await import(pathToFileURL(req.resolve(p)).href)).default;
const [load, lint] = [await imp("@commitlint/load"), await imp("@commitlint/lint")];
const cfg = await load({}, { cwd: process.cwd() });
let raw = "";
for await (const c of process.stdin) raw += c;
const out = [];
for (const m of JSON.parse(raw)) {
  try {
    const r = await lint(m, cfg.rules, {
      parserOpts: { ...cfg.parserPreset?.parserOpts, commentChar: "#" },
      plugins: cfg.plugins, ignores: cfg.ignores, defaultIgnores: cfg.defaultIgnores,
    });
    out.push({ valid: r.valid, errors: r.errors.map((e) => e.name) });
  } catch (e) {
    out.push({ valid: false, errors: ["threw: " + e.message] });
  }
}
console.log(JSON.stringify(out));
`;

test("real commitlint agrees with every parity row (skipped in a tree with no packages)", (t) => {
  if (!hasTool("commitlint", ROOT))
    return t.skip("no node_modules: commitlint is not installed here");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", COMMITLINT_JUDGE], {
    cwd: ROOT,
    input: JSON.stringify(PARITY.map(([m]) => m)),
    encoding: "utf8",
    env: scrubbedGitEnv(),
  });
  assert.equal(r.status, 0, r.stderr);
  const verdicts = JSON.parse(r.stdout.trim().split("\n").at(-1));
  PARITY.forEach(([msg, ok], i) =>
    assert.equal(verdicts[i].valid, ok, `${JSON.stringify(msg)}: commitlint ${verdicts[i].errors}`),
  );
});

test("the fallback says why it refuses", () => {
  const why = (m) => checkMessage(m, RULES).join("\n");
  assert.match(why("update stuff"), /is not "type\(scope\): subject"/);
  assert.match(why("wip: later"), /type "wip" is not one of/);
  assert.match(why("Fix: x"), /must be lower case/);
  assert.match(why("fix: Fix it"), /must start with a lower-case letter/);
  assert.match(why("fix: x "), /starts or ends with whitespace/);
  assert.match(why(`chore: ${LONG(73)}`), /subject is 73 characters; the limit is 72/);
  assert.match(why("fix: x."), /full stop/);
  assert.match(why(`fix: x\n\nBREAKING CHANGE: ${LONG(120)}`), /footer line\(s\) longer than 100/);
});

test("parseMessage and badSubjectCase follow the parser", () => {
  assert.equal(parseMessage(""), null);
  assert.equal(parseMessage("# c\n"), null);
  assert.deepEqual(parseMessage("   "), { blank: true });
  const p = parseMessage(
    "fix(x): y\n\nbody #12\nmore\n# c\n# ------------------------ >8 ------------------------\nz",
  );
  assert.equal(p.type, "fix");
  assert.equal(p.subject, "y");
  assert.deepEqual(p.footer, ["body #12", "more"]);
  assert.equal(badSubjectCase("lower"), false);
  assert.equal(badSubjectCase("Upper"), true);
  assert.equal(badSubjectCase("`Quoted` rest"), false);
  assert.equal(badSubjectCase("2 things"), false);
});

test("hasTool is false in a folder with no node_modules, true where the packages resolve", () => {
  const bare = mkdtempSync(join(tmpdir(), "r2b-bare-"));
  writeFileSync(join(bare, "package.json"), "{}");
  assert.equal(hasTool("lint-staged", bare), false);
  assert.equal(hasTool("commitlint", bare), false);
  const withPkgs = mkdtempSync(join(tmpdir(), "r2b-pkgs-"));
  writeFileSync(join(withPkgs, "package.json"), "{}");
  for (const p of [
    "lint-staged",
    "prettier",
    join("@commitlint", "cli"),
    join("@commitlint", "config-conventional"),
  ]) {
    mkdirSync(join(withPkgs, "node_modules", p), { recursive: true });
    writeFileSync(
      join(withPkgs, "node_modules", p, "package.json"),
      `{"name":"x","version":"1.0.0"}`,
    );
  }
  assert.equal(hasTool("lint-staged", withPkgs), true);
  assert.equal(hasTool("commitlint", withPkgs), true);
  assert.throws(() => hasTool("eslint", bare), /unknown tool/);
});

// ---- the real hooks, in a fake tree with no node_modules -------------------------------------------------------

const git = (cwd, args) =>
  spawnSync("git", args, { cwd, encoding: "utf8", env: { ...scrubbedGitEnv(), HUSKY: "" } });

function fakeTree() {
  const dir = mkdtempSync(join(tmpdir(), "r2b-hooks-"));
  for (const rel of [
    ".husky/pre-commit",
    ".husky/commit-msg",
    "scripts/hook-fallback.mjs",
    "scripts/check-staged-file-size.mjs",
    "commitlint.config.js",
  ]) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    copyFileSync(join(ROOT, rel), join(dir, rel));
  }
  mkdirSync(join(dir, ".husky", "_"), { recursive: true });
  for (const f of readdirSync(join(ROOT, ".husky", "_")))
    copyFileSync(join(ROOT, ".husky", "_", f), join(dir, ".husky", "_", f));
  writeFileSync(join(dir, "package.json"), "{}\n");
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "fixture@example.invalid"],
    ["config", "user.name", "fixture"],
    ["config", "commit.gpgsign", "false"],
    ["config", "core.hooksPath", ".husky/_"],
  ])
    assert.equal(git(dir, args).status, 0, args.join(" "));
  writeFileSync(join(dir, "a.txt"), "a\n");
  assert.equal(git(dir, ["add", "a.txt"]).status, 0);
  return dir;
}

test("fake tree, no node_modules: a bad message is REFUSED by the hook (not skipped)", () => {
  const dir = fakeTree();
  const r = git(dir, ["commit", "-q", "-m", "update stuff"]);
  const out = r.stdout + r.stderr;
  assert.notEqual(r.status, 0, out);
  assert.match(out, /commit-msg: refused/);
  assert.ok(out.includes(FALLBACK_LINE["commit-msg"]), out);
  assert.notEqual(
    git(dir, ["rev-parse", "-q", "--verify", "HEAD"]).status,
    0,
    "nothing was committed",
  );
});

test("fake tree, no node_modules: a good message commits, and each hook prints its one fallback line", () => {
  const dir = fakeTree();
  const r = git(dir, ["commit", "-q", "-m", "chore: add a"]);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  assert.ok(out.includes(FALLBACK_LINE["pre-commit"]), out);
  assert.ok(out.includes(FALLBACK_LINE["commit-msg"]), out);
  assert.equal(git(dir, ["log", "-1", "--format=%s"]).stdout.trim(), "chore: add a");
});

test("fake tree, no node_modules: the size check still runs in the fallback path", () => {
  const dir = fakeTree();
  writeFileSync(join(dir, "big.bin"), Buffer.alloc(1100 * 1024, 1));
  git(dir, ["add", "big.bin"]);
  const r = git(dir, ["commit", "-q", "-m", "chore: add a big file"]);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.notEqual(git(dir, ["rev-parse", "-q", "--verify", "HEAD"]).status, 0);
});

test("loadRules reads the repo config by default and an injected config otherwise", () => {
  assert.ok(RULES.types.includes("chore") && RULES.subjectMax === 72 && RULES.footerMax === 100);
  const off = loadRules({
    rules: { "footer-max-line-length": [0], "subject-max-length": [2, "always", 50] },
  });
  assert.equal(off.footerMax, Infinity);
  assert.equal(off.subjectMax, 50);
  assert.ok(off.types.includes("feat"), "conventional types when the config names none");
  assert.equal(loadRules(null).headerMax, 100);
});

/**
 * Every module load in `src` whose path is not a string literal, as the row-195 guard spec sees one: `import(x)`,
 * `require(x)` / a createRequire-bound loader `(x)`, and `createRequire(...)(x)`. The createRequire call's own
 * parentheses are skipped BALANCED, so a nested `createRequire(join(a, "b"))(join(c, "d"))` is seen (R-462: a
 * `[^)]*` regex stopped at the first `)` and missed it). Comments are dropped first; `req.resolve(x)` loads nothing.
 */
function computedLoads(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const loaders = new Set(["require"]);
  for (const m of code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*createRequire\(/g))
    loaders.add(m[1]);
  const isLiteral = (i) => /^\s*["'`]/.test(code.slice(i));
  const closeOf = (open) => {
    for (let i = open, depth = 0; i < code.length; i++) {
      if (code[i] === "(") depth++;
      else if (code[i] === ")" && --depth === 0) return i;
    }
    return -1;
  };
  const out = [];
  for (const m of code.matchAll(/(?<![\w.$])(import|\w+)\s*\(/g)) {
    const name = m[1];
    const open = m.index + m[0].length - 1;
    if (name === "createRequire") {
      const close = closeOf(open);
      const after = code.slice(close + 1).match(/^\s*\(/);
      if (close !== -1 && after && !isLiteral(close + 1 + after[0].length))
        out.push(code.slice(m.index, close + 1) + "(…)");
    } else if ((name === "import" || loaders.has(name)) && !isLiteral(open + 1))
      out.push(`${name}(…)`);
  }
  return out;
}

test("computedLoads sees every computed load, the nested createRequire form included (R-462)", () => {
  const computed = [
    'createRequire(join(root, "package.json"))(join(root, "commitlint.config.js"))', // the original row-195 offender
    'createRequire(import.meta.url)(join(ROOT, "x.js"))',
    "const req = createRequire(import.meta.url);\nreq(name)",
    "require(path.join(a, b))",
    "await import(url)",
  ];
  for (const src of computed) assert.equal(computedLoads(src).length, 1, src);
  const literal = [
    'createRequire(import.meta.url)("../commitlint.config.js")',
    'const req = createRequire(join(root, "package.json"));\nreq.resolve(p)',
    'require("node:fs"); await import("./x.mjs")',
    "// require(x) in a comment\n/* import(y) */",
  ];
  for (const src of literal) assert.deepEqual(computedLoads(src), [], src);
});

test("row 195: the fallback loads modules only by literal paths (a computed require counts as a DB client)", () => {
  const src = readFileSync(join(ROOT, "scripts", "hook-fallback.mjs"), "utf8");
  assert.deepEqual(computedLoads(src), []);
});
