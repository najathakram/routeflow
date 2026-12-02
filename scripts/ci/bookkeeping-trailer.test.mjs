// The Bookkeeping-Follow-Up trailer read (scripts/lib/bookkeeping-trailer.mjs), as stop.mjs Gates 2/3 and Gate 6
// use it locally. #4727: a "merge master" commit as HEAD carries no trailer of its own, so a HEAD-only read turned a
// routine master merge into a bookkeeping failure. R-677: the read is bounded to commits NOT on the base
// (origin/master), so master's own squash commits (which carry the trailer) never satisfy a branch, whatever the
// merge order. The stop.mjs cases spawn the real hook in a throwaway repo: they pin what the gates DO, not their shape.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import {
  TRAILER_RE,
  branchCommitMessages,
  hasBookkeepingTrailer,
} from "../lib/bookkeeping-trailer.mjs";

const STOP_HOOK = fileURLToPath(new URL("../../.claude/hooks/stop.mjs", import.meta.url));
const TRAILER = "Bookkeeping-Follow-Up: pending";
const GATE6_WARN = "Design Gate (R19, dark — warn only)";

/** A throwaway repo on master. `origin/master` is a plain ref here (no remote), set by `publish()`. */
function makeRepo(files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "rf-trailer-"));
  const git = (...a) => {
    const r = spawnSync("git", a, { cwd: dir, encoding: "utf8", env: scrubbedGitEnv() });
    assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const write = (rel, text) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  };
  const commit = (file, msg) => {
    write(file, `${msg}\n`);
    git("add", file);
    git("commit", "-q", "-m", msg);
  };
  const merge = (ref, msg) => git("merge", "-q", "--no-ff", "-m", msg, ref);
  git("init", "-q", "-b", "master");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.invalid");
  for (const [rel, text] of Object.entries({ "base.txt": "base\n", ...files })) write(rel, text);
  git("add", "-A");
  git("commit", "-q", "-m", "chore: base");
  const publish = () => git("update-ref", "refs/remotes/origin/master", "master");
  publish();
  const read = (args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: scrubbedGitEnv() });
    return r.status === 0 ? r.stdout || "" : "";
  };
  const passes = () => hasBookkeepingTrailer(...branchCommitMessages(read));
  const stop = () =>
    spawnSync(process.execPath, [STOP_HOOK], { cwd: dir, encoding: "utf8", env: scrubbedGitEnv() });
  const done = () => rmSync(dir, { recursive: true, force: true });
  return { dir, git, write, commit, merge, publish, read, passes, stop, done };
}

/** master gets a squash commit carrying the trailer (as every code PR's squash does) and is published. */
const masterSquash = (r, n) => {
  r.git("checkout", "-q", "master");
  r.commit(`m${n}.txt`, `feat: someone else's PR ${n} (#${4700 + n})\n\n${TRAILER}`);
  r.publish();
};

/** feat/x's last real commit carries `message`; then master moves on and is merged into feat/x (normal order). */
function normalOrder(message, files) {
  const r = makeRepo(files);
  r.git("checkout", "-q", "-b", "feat/x");
  r.commit("a.txt", message);
  masterSquash(r, 1);
  r.git("checkout", "-q", "feat/x");
  r.merge("master", "Merge branch 'master' into feat/x");
  return r;
}

test("a merge-master HEAD whose last real commit carries the trailer passes (#4727)", () => {
  const r = normalOrder(`feat: x\n\n${TRAILER}`);
  try {
    assert.match(r.git("log", "-1", "--format=%s"), /^Merge branch 'master'/, "HEAD is the merge");
    assert.ok(!TRAILER_RE.test(r.git("log", "-1", "--format=%B")), "the merge has no trailer");
    assert.equal(r.passes(), true);
  } finally {
    r.done();
  }
});

test("R-677 planted: master's squash commits carry the trailer, the branch's own commit does not: fails", () => {
  const r = normalOrder("feat: x");
  try {
    assert.equal(r.passes(), false, "normal order: the merged-in master commits never count");
  } finally {
    r.done();
  }
});

test("R-677 planted: a branch merged in REVERSE order (master is the merge's first parent) cannot borrow master's trailer", () => {
  const r = makeRepo();
  try {
    r.git("checkout", "-q", "-b", "feat/y");
    r.commit("a.txt", "feat: y with no trailer");
    masterSquash(r, 1);
    masterSquash(r, 2);
    // a fresh branch cut from master that merges the work in: HEAD's first-parent chain is all master
    r.git("checkout", "-q", "-b", "feat/y2", "master");
    r.merge("feat/y", "Merge branch 'feat/y' into feat/y2");
    assert.ok(
      TRAILER_RE.test(r.git("log", "-1", "--first-parent", "--no-merges", "--format=%B")),
      "the planted trap: the newest first-parent non-merge commit is a master squash WITH the trailer",
    );
    assert.equal(r.passes(), false);
    // ...and the same reverse-order branch passes once its own commit carries the trailer
    r.commit("b.txt", `feat: y finished\n\n${TRAILER}`);
    assert.equal(r.passes(), true);
  } finally {
    r.done();
  }
});

test("HEAD on the base: a master squash commit's trailer is not this checkout's", () => {
  const r = makeRepo();
  try {
    masterSquash(r, 1);
    assert.deepEqual(
      branchCommitMessages(r.read).map((m) => m.trim()),
      ["", ""],
      "nothing is ahead of origin/master",
    );
    assert.equal(r.passes(), false);
  } finally {
    r.done();
  }
});

test("no origin/master ref (a fresh fixture or clone): HEAD's own message only", () => {
  const r = makeRepo();
  try {
    r.git("update-ref", "-d", "refs/remotes/origin/master");
    r.git("checkout", "-q", "-b", "feat/z");
    r.commit("a.txt", `feat: z\n\n${TRAILER}`);
    assert.equal(r.passes(), true);
    r.git("checkout", "-q", "master");
    r.commit("m.txt", "chore: master moves on");
    r.git("checkout", "-q", "feat/z");
    r.merge("master", "Merge branch 'master' into feat/z");
    assert.equal(r.passes(), false, "with no base to bound by, a merge HEAD needs its own trailer");
  } finally {
    r.done();
  }
});

test("a plain line match, never git's %(trailers) parser: a blank line before Co-Authored-By still counts", () => {
  const msg = `feat: x\n\nbody\n\n${TRAILER}\n\nCo-Authored-By: Someone <someone@example.invalid>\n`;
  assert.equal(hasBookkeepingTrailer(msg), true);
  assert.equal(hasBookkeepingTrailer("feat: x\n\nBookkeeping-Follow-Up: done"), false);
  assert.equal(hasBookkeepingTrailer("", undefined, null), false);
});

// ── stop.mjs behaviour (R-677: pin what the hook does, not its source shape) ─────────────────────────────
// Each repo has an uncommitted .prisma change (code for Gates 2 and 6, never a Gate 1 prettier target).

test("stop.mjs Gate 2: a merge-master HEAD over a trailer commit defers bookkeeping (exit 0)", () => {
  const r = normalOrder(`feat: x\n\n${TRAILER}`, { ".claude/code-map/_meta.json": "{}\n" });
  try {
    r.write("apps/api/prisma/schema/fixture.prisma", "// change\n");
    const res = r.stop();
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Gate 2: bookkeeping deferred/);
  } finally {
    r.done();
  }
});

test("stop.mjs Gate 2: the planted reverse-order branch with no trailer of its own is blocked (exit 2)", () => {
  const r = makeRepo({ ".claude/code-map/_meta.json": "{}\n" });
  try {
    r.git("checkout", "-q", "-b", "feat/y");
    r.commit("a.txt", "feat: y with no trailer");
    masterSquash(r, 1);
    r.git("checkout", "-q", "-b", "feat/y2", "master");
    r.merge("feat/y", "Merge branch 'feat/y' into feat/y2");
    r.write("apps/api/prisma/schema/fixture.prisma", "// change\n");
    const res = r.stop();
    assert.equal(res.status, 2, res.stdout);
    assert.match(res.stderr, /code-map\/ was not updated/);
  } finally {
    r.done();
  }
});

// Gate 2 anchors on the HAND-written map only. The fleet job's auto PR (generated/** + _meta.json's generated
// block) is machine-owned: its squash commit must not re-anchor 2b, and an uncommitted machine-only map change must
// not satisfy 2a, or code landed since the last hand landing goes unflagged.
const META = { ".claude/code-map/_meta.json": '{ "mappedSha": "0000000000" }\n' };
const autoRefresh = (r) => {
  r.write(".claude/code-map/generated/api/fixture.md", "# generated\n");
  r.write(
    ".claude/code-map/_meta.json",
    '{ "mappedSha": "0000000000", "generated": { "sha": "1" } }\n',
  );
  r.git("add", ".claude/code-map");
  r.git("commit", "-q", "-m", "docs(code-map): auto-refresh to 1111111111 (#4765)");
};

test("stop.mjs Gate 2b: an auto-refresh commit after unmapped code does not re-anchor (exit 2, STALE)", () => {
  const r = makeRepo(META);
  try {
    r.git("checkout", "-q", "-b", "infra/x");
    r.commit(".claude/code-map/INDEX.md", "docs(code-map): hand landing");
    r.commit("apps/api/prisma/schema/fixture.prisma", "feat: code with no map entry");
    autoRefresh(r);
    const res = r.stop();
    assert.equal(res.status, 2, res.stdout);
    assert.match(res.stderr, /code map is STALE/);
  } finally {
    r.done();
  }
});

test("stop.mjs Gate 2b: a hand-written map commit after the code re-anchors (exit 0)", () => {
  const r = makeRepo(META);
  try {
    r.git("checkout", "-q", "-b", "infra/x");
    r.commit("apps/api/prisma/schema/fixture.prisma", "feat: code");
    autoRefresh(r);
    r.commit(".claude/code-map/CHANGELOG.md", "docs(code-map): hand landing for the code");
    const res = r.stop();
    assert.equal(res.status, 0, res.stderr);
  } finally {
    r.done();
  }
});

test("stop.mjs Gate 2a: uncommitted code with only generated/ or _meta.json changed is blocked (exit 2)", () => {
  for (const mapFile of [
    ".claude/code-map/generated/api/fixture.md",
    ".claude/code-map/_meta.json",
  ]) {
    const r = makeRepo(META);
    try {
      r.git("checkout", "-q", "-b", "infra/x");
      r.write("apps/api/prisma/schema/fixture.prisma", "// change\n");
      r.write(mapFile, '{ "generated": { "sha": "2" } }\n');
      const res = r.stop();
      assert.equal(res.status, 2, `${mapFile}: ${res.stdout}`);
      assert.match(res.stderr, /code-map\/ was not updated/, mapFile);
    } finally {
      r.done();
    }
  }
});

test("stop.mjs Gate 2a: uncommitted code with a hand-written map change passes (exit 0)", () => {
  const r = makeRepo(META);
  try {
    r.git("checkout", "-q", "-b", "infra/x");
    r.write("apps/api/prisma/schema/fixture.prisma", "// change\n");
    r.write(".claude/code-map/api.md", "# api\n");
    const res = r.stop();
    assert.equal(res.status, 0, res.stderr);
  } finally {
    r.done();
  }
});

test("stop.mjs Gate 6: a Design-Gate line on the last real commit under a merge-master HEAD is silent", () => {
  const r = makeRepo({ ".claude/skills/future-proof/SKILL.md": "---\nname: future-proof\n---\n" });
  try {
    r.git("checkout", "-q", "-b", "feat/gate-below-merge");
    r.write("apps/api/prisma/schema/fixture.prisma", "// committed change\n");
    r.git("add", "apps");
    r.git("commit", "-q", "-m", "feat: x\n\nDesign-Gate: local-assets/specs/sa-999-x.md");
    masterSquash(r, 1);
    r.git("checkout", "-q", "feat/gate-below-merge");
    r.merge("master", "Merge branch 'master' into feat/gate-below-merge");
    const res = r.stop();
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stderr.includes(GATE6_WARN), `Gate 6 warned:\n${res.stderr}`);
    // control: with no gate on any branch commit, the same shape warns
    const bare = makeRepo({
      ".claude/skills/future-proof/SKILL.md": "---\nname: future-proof\n---\n",
    });
    try {
      bare.git("checkout", "-q", "-b", "feat/no-gate");
      bare.write("apps/api/prisma/schema/fixture.prisma", "// committed change\n");
      bare.git("add", "apps");
      bare.git("commit", "-q", "-m", "feat: x");
      masterSquash(bare, 1);
      bare.git("checkout", "-q", "feat/no-gate");
      bare.merge("master", "Merge branch 'master' into feat/no-gate");
      assert.ok(bare.stop().stderr.includes(GATE6_WARN), "control: no gate anywhere warns");
    } finally {
      bare.done();
    }
  } finally {
    r.done();
  }
});
