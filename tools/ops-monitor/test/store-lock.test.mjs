// A git process killed mid-commit leaves <store>/.git/index.lock behind; the writer clears it only
// when it is old AND no live git process could own it.
import "./local-tree.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearStaleStoreLock, staleLockVerdict } from "../lib/store-lock.mjs";

const NOW = Date.parse("2026-12-01T09:00:00Z");
const MIN = 60_000;

test("staleLockVerdict: no lock, a young lock, or a possible owner leaves it", () => {
  assert.equal(staleLockVerdict({ lockMtimeMs: null, now: NOW, gitStarts: [] }), null);
  const young = staleLockVerdict({ lockMtimeMs: NOW - 2 * MIN, now: NOW, gitStarts: [] });
  assert.equal(young.clear, false);
  assert.match(young.line, /2 min old; left/);
  const owned = staleLockVerdict({
    lockMtimeMs: NOW - 20 * MIN,
    now: NOW,
    gitStarts: [NOW - 30 * MIN],
  });
  assert.equal(owned.clear, false);
  assert.match(owned.line, /a git process that started before it is still running/);
  const unknown = staleLockVerdict({ lockMtimeMs: NOW - 20 * MIN, now: NOW, gitStarts: null });
  assert.equal(unknown.clear, false);
  assert.match(unknown.line, /could not list git processes/);
});

test("staleLockVerdict: old and no git process alive from before it -> clear", () => {
  const v = staleLockVerdict({
    lockMtimeMs: NOW - 20 * MIN,
    now: NOW,
    gitStarts: [NOW - 1 * MIN], // started after the lock: cannot be its owner
  });
  assert.equal(v.clear, true);
  assert.match(v.line, /cleared a stale store index\.lock \(20 min old\)/);
});

function store() {
  const dir = mkdtempSync(join(tmpdir(), "store-lock-"));
  mkdirSync(join(dir, ".git"));
  return dir;
}

test("clearStaleStoreLock: removes an old unowned lock and leaves a dated note for ops-health", () => {
  const dir = store();
  try {
    const lock = join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    const t = (NOW - 20 * MIN) / 1000;
    utimesSync(lock, t, t);
    const note = join(dir, "store-lock.txt");
    const line = clearStaleStoreLock({ dir, note, now: NOW, gitStarts: () => [] });
    assert.match(line, /cleared a stale store index\.lock/);
    assert.equal(existsSync(lock), false);
    assert.match(readFileSync(note, "utf8"), /^2026-12-01T09:00:00\.000Z cleared a stale store/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 12-29 09:35Z: an rf killed in the middle of its commit blocked every later write.
test("W-3585 aside: an empty lock over 2 minutes old is renamed; a young, filled or owned one stays", () => {
  const dir = store();
  try {
    const lock = join(dir, ".git", "index.lock");
    const check = (text, ageMin, starts = []) => {
      writeFileSync(lock, text);
      const t = (NOW - ageMin * MIN) / 1000;
      utimesSync(lock, t, t);
      return clearStaleStoreLock({ dir, now: NOW, aside: true, gitStarts: () => starts });
    };
    assert.equal(check("", 1), null);
    assert.equal(check("half an index", 5), null);
    assert.match(check("", 5, [NOW - 6 * MIN]), /left \(a git process/);
    assert.equal(existsSync(lock), true);
    assert.match(check("", 5), /cleared a stale store index\.lock/);
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(`${lock}.stale-${NOW}`), true, "set aside, not deleted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearStaleStoreLock: no lock -> null and no note; an owned lock stays", () => {
  const dir = store();
  try {
    const note = join(dir, "store-lock.txt");
    assert.equal(clearStaleStoreLock({ dir, note, now: NOW, gitStarts: () => [] }), null);
    assert.equal(existsSync(note), false);
    const lock = join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    const t = (NOW - 20 * MIN) / 1000;
    utimesSync(lock, t, t);
    const line = clearStaleStoreLock({ dir, note, now: NOW, gitStarts: () => [NOW - 60 * MIN] });
    assert.match(line, /left/);
    assert.equal(existsSync(lock), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearStaleStoreLock: a lock rewritten while git processes are listed is left alone", () => {
  const dir = store();
  try {
    const lock = join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    const t = (NOW - 20 * MIN) / 1000;
    utimesSync(lock, t, t);
    const note = join(dir, "store-lock.txt");
    // a git process takes the lock again during the (up to 20 s) process listing
    const gitStarts = () => {
      writeFileSync(lock, "a fresh index being written");
      return [];
    };
    const line = clearStaleStoreLock({ dir, note, now: NOW, gitStarts });
    assert.equal(existsSync(lock), true);
    assert.match(line, /changed while checking; left/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 12-02: the clear was refused for an hour because git pushes queued in pre-push hooks elsewhere on
// the PC started before the lock. Only a git the ops monitor started can own the store's index.lock.
test("storeGitStarts: only git whose parent is an ops-monitor process counts", async () => {
  const { storeGitStarts } = await import("../lib/store-lock.mjs");
  const rows = [
    {
      startMs: 1,
      parentCmd: String.raw`"node.exe" C:\x\wt\fleet-master\tools\ops-monitor\server.mjs --views`,
    },
    { startMs: 2, parentCmd: "node /home/u/routeflow/tools/ops-monitor/bin/rf.mjs event note W-1" },
    { startMs: 3, parentCmd: String.raw`C:\Program Files\Git\bin\sh.exe .husky/pre-push origin` },
    { startMs: 4, parentCmd: '"git.exe" push origin HEAD' },
    { startMs: 5, parentCmd: "" },
    { startMs: 6, parentCmd: null },
  ];
  assert.deepEqual(storeGitStarts(rows), [1, 2]);
  assert.deepEqual(storeGitStarts(rows, { orphans: true }), [1, 2, 5, 6], "W-3585: parent gone");
  assert.equal(storeGitStarts(null), null, "unlistable stays unlistable (left, never cleared)");
});
