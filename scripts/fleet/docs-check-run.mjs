// W-1956: the thin runner behind docs-check.mjs. It makes the PR head available locally, then runs the three
// existing checkers (never a re-implementation): leak-check.mjs on the diff, `bugs.mjs sync --check` and
// validate-lessons.mjs. Nothing from the PR tree is ever executed: the scripts come from master, and only the
// head's changed data files (bug files, status files, lessons) are laid over a copy of master's data.
// Every failure to RUN a check is a failed check (fail closed).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import { registrySource } from "../lib/registry-root.mjs";

/** What the two tree checks read, taken from master: scripts (and what they import), the register, lessons. */
export const TREE_PATHS = ["scripts", registrySource().prefix, ".claude/lessons", "package.json"];

/** The only head files that reach the tree copy: register bug/status files and lessons. */
export const isDataPath = (f, prefix = registrySource().prefix) =>
  f.startsWith(`${prefix}/bugs/`) ||
  f.startsWith(`${prefix}/status/`) ||
  f.startsWith(".claude/lessons/");

/** Master's caps win: the head's _meta.json is kept except maxEntries and maxBytes, which are master's. */
export function applyMasterCaps(headText, masterText) {
  const head = JSON.parse(headText);
  const master = JSON.parse(masterText);
  for (const k of ["maxEntries", "maxBytes"]) {
    if (k in master) head[k] = master[k];
    else delete head[k];
  }
  return `${JSON.stringify(head, null, 2)}\n`;
}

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
    stdout: r.stdout ?? "",
    error: r.error,
  };
};

const tail = (s, n = 400) => String(s).trim().split(/\r?\n/).slice(-6).join(" | ").slice(-n);

/**
 * Runners { paths, leak, sync, lessons } for one PR head, each async () => { ok, detail }.
 * exec(cmd, args, { cwd }) => { status, out, stdout } is the test seam; repoDir is the desk's own checkout.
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

  // The changed paths at the exact sha, from git itself: [{ path, binary }].
  let diff = null;
  const changes = () => {
    if (diff) return diff;
    const base = ready();
    const d = git(["diff", "--numstat", "-z", "--no-renames", `${base}..${sha}`]);
    if (d.status !== 0) throw new Error(`git diff failed: ${tail(d.out)}`);
    return (diff = (d.stdout ?? d.out)
      .split("\0")
      .filter(Boolean)
      .map((rec) => {
        const [add, del, ...rest] = rec.split("\t");
        return { path: rest.join("\t"), binary: add === "-" && del === "-" };
      }));
  };

  let tree = null;
  const cleanup = () => {
    if (tree) fs.rmSync(tree, { recursive: true, force: true });
    tree = null;
  };
  /**
   * A copy of master's tree (scripts, register, lessons) with the head's changed data files laid over it,
   * made once per run and removed by cleanup(). A failure while building removes the copy before it throws.
   */
  const treeAt = () => {
    if (tree) return tree;
    ready();
    const dir = mkTmp();
    tree = dir;
    try {
      const tar = path.join(dir, "master.tar");
      const a = git(["archive", "--format=tar", "-o", tar, "origin/master", "--", ...TREE_PATHS]);
      if (a.status !== 0) throw new Error(`git archive failed: ${tail(a.out)}`);
      const x = exec("tar", ["-xf", "master.tar"], { cwd: dir });
      if (x.status !== 0) throw new Error(`tar failed: ${tail(x.out)}`);
      fs.rmSync(tar, { force: true });
      for (const { path: f } of changes().filter((c) => isDataPath(c.path))) {
        const dest = path.join(dir, ...f.split("/"));
        if (git(["cat-file", "-e", `${sha}:${f}`]).status !== 0) {
          fs.rmSync(dest, { force: true });
          continue;
        }
        const show = git(["show", `${sha}:${f}`]);
        if (show.status !== 0) throw new Error(`git show failed for ${f}`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, show.stdout ?? show.out);
      }
      // The lessons caps are master's, never the PR's own _meta.json.
      const meta = path.join(dir, ".claude", "lessons", "_meta.json");
      if (changes().some((c) => c.path === ".claude/lessons/_meta.json") && fs.existsSync(meta)) {
        const m = git(["show", "origin/master:.claude/lessons/_meta.json"]);
        if (m.status !== 0) throw new Error("master's lessons _meta.json is unreadable");
        fs.writeFileSync(meta, applyMasterCaps(fs.readFileSync(meta, "utf8"), m.stdout ?? m.out));
      }
      return dir;
    } catch (e) {
      cleanup();
      throw e;
    }
  };

  const node = (script, args, cwd) => exec(process.execPath, [script, ...args], { cwd });
  const verdict = (r, name) =>
    r.status === 0
      ? { ok: true, detail: "" }
      : { ok: false, detail: `${name} exit ${r.status}: ${tail(r.out)}` };
  return {
    async paths() {
      const c = changes();
      return {
        ok: true,
        detail: "",
        paths: c.map((x) => x.path),
        binary: c.filter((x) => x.binary).map((x) => x.path),
      };
    },
    async leak() {
      const base = ready();
      const script = path.join(repoDir, "scripts", "leak-check.mjs");
      return verdict(node(script, ["--range", `${base}..${sha}`], repoDir), "leak-check");
    },
    async sync() {
      const dir = treeAt();
      const script = path.join(dir, "scripts", "campaign", "bugs.mjs");
      const r = verdict(node(script, ["sync", "--check"], dir), "bugs.mjs sync --check");
      if (!r.ok) return r;
      // sync --check walks the ledger's rows, so a bug file with no row would pass it: refuse that here.
      const prefix = registrySource().prefix;
      const ledger = fs.readFileSync(path.join(dir, ...prefix.split("/"), "bugs.jsonl"), "utf8");
      const ids = new Set(
        ledger
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l).id;
            } catch {
              return null;
            }
          }),
      );
      const orphan = changes()
        .map((c) => c.path)
        .filter((f) => f.startsWith(`${prefix}/bugs/`) && f.endsWith(".md"))
        .filter((f) => fs.existsSync(path.join(dir, ...f.split("/"))))
        .find((f) => !ids.has(path.basename(f, ".md")));
      return orphan ? { ok: false, detail: `${orphan} has no row in the ledger` } : r;
    },
    async lessons() {
      const dir = treeAt();
      const script = path.join(dir, "scripts", "validate-lessons.mjs");
      return verdict(node(script, [], dir), "validate-lessons");
    },
    /** Remove the tree copy (a directory this runner created under the OS temp dir). */
    cleanup,
  };
}
