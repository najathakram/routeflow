import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// scripts/red-probe-guard.mjs: the pre-push refusal of a fix-revert probe's marker line. Origin
// (2026-12-02 22:20Z): a probe's `return;` carrying the marker survived a reboot in a builder's
// tree and switched off a credit floor; only luck caught it before the push. Every case drives the
// REAL script against a throwaway git repo, so the contract is the process's exit status and stderr.
//
// The marker is built from two parts here and in the script, so neither file carries it whole and
// this spec can itself be pushed through the guard it tests.
const MARKER = ["RED", "PROBE"].join("-");
const SCRIPT = path.resolve(__dirname, "../../../../scripts/red-probe-guard.mjs");
const HOOK = path.resolve(__dirname, "../../../../.husky/pre-push");

// B420: strip every GIT_* variable so a spawn inside pre-push never operates on the pushing repo.
const { scrubbedGitEnv } = require("../../../../scripts/lib/scrubbed-git-env.cjs") as {
  scrubbedGitEnv: () => NodeJS.ProcessEnv;
};

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: scrubbedGitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

describe("red-probe-guard.mjs contract", () => {
  let repo: string;
  let base: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "red-probe-guard-"));
    git(repo, "init", "-q", "-b", "master");
    git(repo, "config", "user.email", "t@example.test");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "commit.gpgsign", "false");
    write("src/floor.ts", "export function floor(x: number) {\n  return Math.max(x, 0);\n}\n");
    write("src/probed.ts", `export function f() {\n  return; // ${MARKER}\n}\n`);
    base = commit("base");
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  function write(rel: string, content: string) {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  function commit(msg: string): string {
    git(repo, "add", "--", ".");
    git(repo, "commit", "-q", "-m", msg);
    return git(repo, "rev-parse", "HEAD");
  }

  function guard(args: string[], input?: string) {
    return spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: repo,
      encoding: "utf8",
      input,
      env: scrubbedGitEnv(),
    });
  }

  const range = () => ["--base", base, "--head", "HEAD"];

  it("refuses an outgoing ADDED marker line and prints its file:line", () => {
    write(
      "src/floor.ts",
      `export function floor(x: number) {\n  return; // ${MARKER}\n  return Math.max(x, 0);\n}\n`,
    );
    commit("probe left behind");
    const r = guard(range());
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("src/floor.ts:2");
    expect(r.stderr).toContain(MARKER);
  });

  it("allows a push that REMOVES a marker line", () => {
    write("src/probed.ts", "export function f() {\n  return 1;\n}\n");
    commit("probe removed");
    const r = guard(range());
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("allows a clean push, and an untouched marker line already on the base", () => {
    write("src/other.ts", "export const other = 1;\n");
    commit("clean");
    expect(guard(range()).status).toBe(0);
  });

  it("judges the net outgoing change: a marker added then removed on the branch passes", () => {
    write("src/floor.ts", `export function floor(x: number) {\n  return; // ${MARKER}\n}\n`);
    commit("probe");
    write("src/floor.ts", "export function floor(x: number) {\n  return Math.max(x, 0);\n}\n");
    commit("probe undone");
    expect(guard(range()).status).toBe(0);
  });

  it("does not judge Markdown: a doc may name the marker", () => {
    write("docs/probes.md", `Every probe edit carries the ${MARKER} marker.\n`);
    commit("doc");
    expect(guard(range()).status).toBe(0);
  });

  it("reports every hit, across files, with each file:line", () => {
    write("src/a.ts", `const a = 1;\nconst b = 2; /* ${MARKER} */\n`);
    write("scripts/b.mjs", `// ${MARKER}\nexport {};\n`);
    commit("two probes");
    const r = guard(range());
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("src/a.ts:2");
    expect(r.stderr).toContain("scripts/b.mjs:1");
  });

  it("hook mode: judges the pushed sha from git's pre-push stdin against origin/master", () => {
    git(repo, "update-ref", "refs/remotes/origin/master", base);
    write("src/floor.ts", `export function floor(x: number) {\n  return; // ${MARKER}\n}\n`);
    const head = commit("probe");
    const zero = "0".repeat(40);
    const r = guard([], `refs/heads/fix/x ${head} refs/heads/fix/x ${zero}\n`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("src/floor.ts:2");
  });

  it("hook mode: a branch delete pushes no lines and passes", () => {
    git(repo, "update-ref", "refs/remotes/origin/master", base);
    const zero = "0".repeat(40);
    const r = guard([], `(delete) ${zero} refs/heads/fix/x ${base}\n`);
    expect(r.status).toBe(0);
  });

  it("hook mode: with no origin/master to judge from, it refuses (fails closed, exit 2)", () => {
    write("src/other.ts", "export const other = 1;\n");
    const head = commit("clean");
    const zero = "0".repeat(40);
    const r = guard([], `refs/heads/fix/x ${head} refs/heads/fix/x ${zero}\n`);
    expect(r.status).toBe(2);
  });

  it("is wired into .husky/pre-push ahead of the SKIP_VERIFY hatch", () => {
    const hook = fs.readFileSync(HOOK, "utf8");
    const call = hook.indexOf("node scripts/red-probe-guard.mjs");
    const hatch = hook.indexOf('if [ "$SKIP_VERIFY" = "1" ]');
    expect(call).toBeGreaterThan(-1);
    expect(hatch).toBeGreaterThan(call);
  });
});
