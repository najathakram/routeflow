// node --test scripts/hook-fallback.test.mjs  (R2-B row 3: commit hooks in a tree with no packages)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FALLBACK_LINE, checkMessage, hasTool, headerOf, loadRules } from "./hook-fallback.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { scrubbedGitEnv } = createRequire(import.meta.url)("./lib/scrubbed-git-env.cjs");
const RULES = loadRules(ROOT);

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
});

test("checkMessage accepts good Conventional Commits headers, with a body and trailers", () => {
  for (const msg of [
    "chore: tidy the hook",
    "fix(orders): keep the sale date when a draft is copied",
    "feat(api)!: drop the v0 route",
    "chore(verify): list all failures\n\nBody line.\n\nBookkeeping-Follow-Up: pending\n",
    "# a comment git adds\n\ndocs: say why\n",
  ])
    assert.deepEqual(checkMessage(msg, RULES), [], msg);
});

test("checkMessage lets git's own merge / revert / fixup titles through, as commitlint does", () => {
  for (const msg of [
    "Merge remote-tracking branch 'origin/master' into chore/x",
    "Merge branch 'master' into chore/x",
    "Merge pull request #12 from acme/x",
    'Revert "feat: thing"',
    "fixup! chore: tidy",
    "squash! chore: tidy",
  ])
    assert.deepEqual(checkMessage(msg, RULES), [], msg);
});

test("checkMessage refuses a bad header and says why", () => {
  const cases = [
    ["update stuff", /is not "type\(scope\): subject"/],
    ["Fix: capital type", /is not "type\(scope\): subject"/],
    ["feature: not a house type", /type "feature" is not one of/],
    ["wip: later", /type "wip" is not one of/],
    ["chore:no space", /is not "type\(scope\): subject"/],
    ["chore: ", /subject is empty|is not "type\(scope\): subject"/],
    ["chore: ends with a stop.", /full stop/],
    [`chore: ${"x".repeat(73)}`, /subject is 73 characters; the limit is 72/],
    [`chore(${"s".repeat(60)}): ${"x".repeat(40)}`, /header is \d+ characters; the limit is 100/],
    ["", /empty/],
    ["# only a comment\n\n", /empty/],
  ];
  for (const [msg, re] of cases) {
    const p = checkMessage(msg, RULES);
    assert.ok(p.length > 0, `should refuse: ${JSON.stringify(msg)}`);
    assert.match(p.join("\n"), re, JSON.stringify(msg));
  }
});

test("headerOf skips comment and blank lines", () => {
  assert.equal(headerOf("# c\n\n  \nfix: a\nbody"), "fix: a");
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
