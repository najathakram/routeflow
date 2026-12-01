// The Bookkeeping-Follow-Up trailer read (scripts/lib/bookkeeping-trailer.mjs), as stop.mjs Gates 2/3 and Gate 6
// use it locally. #4727: a "merge master" commit as HEAD carries no trailer of its own, so a HEAD-only read turned a
// routine master merge into a bookkeeping failure.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import {
  TRAILER_RE,
  branchCommitMessages,
  hasBookkeepingTrailer,
} from "../lib/bookkeeping-trailer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TRAILER = "Bookkeeping-Follow-Up: pending";

/** A throwaway repo: master with one commit, and a feature branch whose last real commit carries `message`. */
function repo(message) {
  const dir = mkdtempSync(path.join(tmpdir(), "rf-trailer-"));
  const git = (...a) => {
    const r = spawnSync("git", a, { cwd: dir, encoding: "utf8", env: scrubbedGitEnv() });
    assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const commit = (file, msg) => {
    writeFileSync(path.join(dir, file), `${msg}\n`);
    git("add", file);
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", msg);
  };
  git("init", "-q", "-b", "master");
  commit("base.txt", "chore: base");
  git("checkout", "-q", "-b", "feat/x");
  commit("a.txt", message);
  git("checkout", "-q", "master");
  commit("m.txt", "chore: master moves on");
  git("checkout", "-q", "feat/x");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "merge",
    "-q",
    "--no-ff",
    "--no-edit",
    "master",
  );
  const run = (args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: scrubbedGitEnv() });
    return r.status === 0 ? r.stdout : "";
  };
  return { dir, run, git };
}

test("a merge-master HEAD whose last real commit carries the trailer passes (#4727)", () => {
  const { dir, run, git } = repo(`feat: x\n\n${TRAILER}`);
  try {
    assert.match(git("log", "-1", "--format=%s"), /^Merge branch 'master'/, "HEAD is the merge");
    assert.ok(!TRAILER_RE.test(git("log", "-1", "--format=%B")), "the merge itself has no trailer");
    assert.equal(hasBookkeepingTrailer(...branchCommitMessages(run)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no trailer anywhere on the branch fails", () => {
  const { dir, run } = repo("feat: x");
  try {
    assert.equal(hasBookkeepingTrailer(...branchCommitMessages(run)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a plain line match, never git's %(trailers) parser: a blank line before Co-Authored-By still counts", () => {
  const msg = `feat: x\n\nbody\n\n${TRAILER}\n\nCo-Authored-By: Someone <someone@example.invalid>\n`;
  assert.equal(hasBookkeepingTrailer(msg), true);
  assert.equal(hasBookkeepingTrailer("feat: x\n\nBookkeeping-Follow-Up: done"), false);
  assert.equal(hasBookkeepingTrailer("", undefined, null), false);
});

test("stop.mjs reads the trailer and the commit Design Gate through the shared branch read, never HEAD alone", () => {
  const src = readFileSync(path.join(ROOT, ".claude/hooks/stop.mjs"), "utf8");
  assert.match(src, /branchCommitMessages/);
  assert.doesNotMatch(src, /git log -1 --format=%B/, "no HEAD-only message read is left");
  assert.doesNotMatch(src, /%\(trailers/, "no gate relies on git's trailer parser");
});
