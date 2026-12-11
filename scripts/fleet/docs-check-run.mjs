// W-1956: the thin runner behind docs-check.mjs. It makes the PR head available locally, then runs the three
// existing checkers (never a re-implementation): leak-check.mjs on the diff, `bugs.mjs sync --check` and
// validate-lessons.mjs on a copy of the head's tree. Every failure to RUN a check is a failed check (fail closed).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";

/** The paths the two tree checks read: scripts (and what they import), the register, the lessons, package.json. */
export const TREE_PATHS = ["scripts", ".claude/campaign", ".claude/lessons", "package.json"];

const defaultExec = (cmd, args, { cwd, timeout = 120_000 } = {}) => {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: scrubbedGitEnv(),
    maxBuffer: 64 * 1024 * 1024,
    timeout,
    windowsHide: true,
  });
  return {
    status: r.error ? null : r.status,
    out: `${r.stdout ?? ""}${r.stderr ?? ""}`,
    error: r.error,
  };
};

const tail = (s, n = 400) => String(s).trim().split(/\r?\n/).slice(-6).join(" | ").slice(-n);

/**
 * Runners { leak, sync, lessons } for one PR head, each async () => { ok, detail }.
 * exec(cmd, args, { cwd }) => { status, out } is the test seam; repoDir is the desk's own checkout.
 */
export function docsRunners({
  repoDir,
  pr,
  sha,
  exec = defaultExec,
  mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "docs-check-")),
}) {
  const git = (args, opts) => exec("git", ["-C", repoDir, ...args], opts);
  let baseSha = null;
  const ready = () => {
    if (baseSha) return baseSha;
    if (git(["cat-file", "-e", `${sha}^{commit}`]).status !== 0) {
      const f = git(["fetch", "-q", "origin", `refs/pull/${pr}/head`]);
      if (f.status !== 0 || git(["cat-file", "-e", `${sha}^{commit}`]).status !== 0)
        throw new Error(`head ${sha.slice(0, 10)} is not available locally`);
    }
    const m = git(["fetch", "-q", "origin", "master"]);
    if (m.status !== 0) throw new Error("could not fetch master");
    const b = git(["merge-base", "origin/master", sha]);
    const base = b.out.trim();
    if (b.status !== 0 || !/^[0-9a-f]{40}$/.test(base))
      throw new Error("no merge base with master");
    return (baseSha = base);
  };

  let tree = null;
  /** A copy of the head's tree (only TREE_PATHS), made once per run and removed by cleanup(). */
  const treeAt = () => {
    if (tree) return tree;
    ready();
    const dir = mkTmp();
    const tar = path.join(dir, "head.tar");
    const a = git(["archive", "--format=tar", "-o", tar, sha, "--", ...TREE_PATHS]);
    if (a.status !== 0) throw new Error(`git archive failed: ${tail(a.out)}`);
    const x = exec("tar", ["-xf", "head.tar"], { cwd: dir });
    if (x.status !== 0) throw new Error(`tar failed: ${tail(x.out)}`);
    fs.rmSync(tar, { force: true });
    return (tree = dir);
  };

  const node = (script, args, cwd) => exec(process.execPath, [script, ...args], { cwd });
  return {
    async leak() {
      const base = ready();
      const r = node(
        path.join(repoDir, "scripts", "leak-check.mjs"),
        ["--range", `${base}..${sha}`],
        repoDir,
      );
      return r.status === 0
        ? { ok: true, detail: "" }
        : { ok: false, detail: `leak-check exit ${r.status}: ${tail(r.out)}` };
    },
    async sync() {
      const dir = treeAt();
      const r = node(path.join(dir, "scripts", "campaign", "bugs.mjs"), ["sync", "--check"], dir);
      return r.status === 0
        ? { ok: true, detail: "" }
        : { ok: false, detail: `bugs.mjs sync --check exit ${r.status}: ${tail(r.out)}` };
    },
    async lessons() {
      const dir = treeAt();
      const r = node(path.join(dir, "scripts", "validate-lessons.mjs"), [], dir);
      return r.status === 0
        ? { ok: true, detail: "" }
        : { ok: false, detail: `validate-lessons exit ${r.status}: ${tail(r.out)}` };
    },
    /** Remove the tree copy (a directory this runner created under the OS temp dir). */
    cleanup() {
      if (tree) fs.rmSync(tree, { recursive: true, force: true });
      tree = null;
    },
  };
}
