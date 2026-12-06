// node --test scripts/ci/new-clones-block.test.mjs
// Guard 2 BLOCKS (W-1741, owner 2026-12-06 "Yes, make it block"): a new clone with no valid Reuse-Waiver exits 1.
// Uses decide() with ready-made clone warnings in a throwaway git repo, so it needs no jscpd.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import { decide, parseWaivers } from "./new-clones.mjs";

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: scrubbedGitEnv() });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

const CLONE = [
  {
    file: "src/c.ts",
    line: 3,
    endLine: 20,
    otherFile: "src/a.ts",
    otherLine: 1,
    tokens: 90,
    kind: "renamed",
  },
];

/** A repo with a `base` branch and one feature commit whose message is `msg` (subject, optional trailer body). */
function repo(msg = ["feat: add c"]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "new-clones-block-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.test");
  git(dir, "config", "user.name", "t");
  git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  git(dir, "branch", "base");
  git(dir, "commit", "-q", "--allow-empty", ...msg.flatMap((m) => ["-m", m]));
  return dir;
}
const run = (dir, warnings, extra = {}) => {
  const lines = [];
  const logPath = path.join(dir, "audit.log");
  const res = decide({
    warnings,
    note: "",
    cwd: dir,
    base: "base",
    prBody: "",
    logPath,
    log: (l) => lines.push(l),
    ...extra,
  });
  return { ...res, lines, logPath };
};
const withRepo = (msg, fn) => {
  const dir = repo(msg);
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test("a clone with no waiver blocks and names the existing file:line and how to waive", () => {
  withRepo(["feat: add c"], (dir) => {
    const r = run(dir, CLONE);
    assert.equal(r.code, 1);
    const out = r.lines.join("\n");
    assert.match(out, /::error file=src\/c\.ts,line=3/);
    assert.match(out, /src\/a\.ts:1/);
    assert.match(out, /Reuse-Waiver: <why/);
    assert.equal(fs.existsSync(r.logPath), false);
  });
});

test("a clone with a valid Reuse-Waiver trailer passes and the waiver is logged", () => {
  withRepo(["feat: add c", "Reuse-Waiver: the module shell is a template by design"], (dir) => {
    const r = run(dir, CLONE);
    assert.equal(r.code, 0);
    assert.match(r.markdown, /WAIVED by Reuse-Waiver/);
    const log = fs.readFileSync(r.logPath, "utf8");
    assert.match(
      log,
      /^\S+ \| \S+ \| [0-9a-f]+ \| docs-only=no \| reuse-waiver \(1 new clone\): the module shell is a template by design$/m,
    );
  });
});

test("a valid waiver in the PR body passes and is logged", () => {
  withRepo(["feat: add c"], (dir) => {
    const r = run(dir, CLONE, {
      prBody: "## Why\n\nReuse-Waiver: generated Nest module shell, same by design\n",
    });
    assert.equal(r.code, 0);
    assert.match(fs.readFileSync(r.logPath, "utf8"), /generated Nest module shell/);
  });
});

test("an empty, placeholder or too-short waiver still blocks", () => {
  for (const reason of ["", "n/a", "none", "fourteen chars", "   x   "]) {
    withRepo(["feat: add c", `Reuse-Waiver: ${reason}`], (dir) => {
      const r = run(dir, CLONE);
      assert.equal(r.code, 1, JSON.stringify(reason));
      assert.equal(fs.existsSync(r.logPath), false);
    });
  }
  assert.equal(parseWaivers("Reuse-Waiver: exactly15chars!").valid.length, 1);
  assert.equal(parseWaivers("Reuse-Waiver: 14chars-only!!").valid.length, 0);
});

test("a waiver on a commit outside the push range does not count", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "new-clones-block-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "t@example.test");
    git(dir, "config", "user.name", "t");
    git(
      dir,
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "old",
      "-m",
      "Reuse-Waiver: an older PR waived its own copy",
    );
    git(dir, "branch", "base");
    git(dir, "commit", "-q", "--allow-empty", "-m", "feat: add c");
    assert.equal(run(dir, CLONE).code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no clone passes", () => {
  withRepo(["feat: add c"], (dir) => {
    const r = run(dir, []);
    assert.equal(r.code, 0);
    assert.match(r.markdown, /No new clones/);
  });
});

test("when the git waiver lookup throws, a valid PR-body waiver is still honoured; without one it blocks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "new-clones-block-"));
  try {
    const logPath = path.join(dir, "audit.log");
    const go = (prBody) => {
      const lines = [];
      const r = decide({
        warnings: CLONE,
        note: "",
        cwd: dir,
        base: "no-such-ref",
        prBody,
        logPath,
        log: (l) => lines.push(l),
      });
      return { ...r, lines };
    };
    const blocked = go("");
    assert.equal(blocked.code, 1);
    assert.match(blocked.lines.join("\n"), /waiver lookup failed::git could not be read.*PR body/);
    assert.equal(go("Reuse-Waiver: the body waiver is enough here").code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
