// 12-02 07:19Z: a specs pass held the specs lock 365 s. Its `git commit` hung (an auto gc under disk
// load), the 120 s kill left .git/index.lock in the store, and the heartbeat kept the lock "alive"
// the whole time, so every `rf event note` failed for want of the lock. A heartbeat proves the
// process lives, not that the hold makes progress. So: a hold has a lease; git inside the hold is
// killed by the lease's end; past the lease (plus a grace) a waiter takes over; no git under the
// lock runs auto gc; and the index.lock our own killed git leaves is removed at once.
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../lib/git-exec.mjs";
import { exec, fenceWrites, GIT_NO_AUTO_GC, WRITE_FENCE_MS, withSpecsLock } from "../lib/store.mjs";

const tmp = mkdtempSync(join(tmpdir(), "specs-lease-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 5000) => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error("until: timed out");
    await sleep(10);
  }
};
const owner = (home) => JSON.parse(readFileSync(join(home, "specs.lock", "owner.json"), "utf8"));

test("the owner file carries the lease's end", async () => {
  const home = join(tmp, "h1");
  let free;
  const hold = new Promise((r) => (free = r));
  const p = withSpecsLock(() => hold, { home, leaseMs: 5000 });
  await until(() => existsSync(join(home, "specs.lock", "owner.json")));
  const o = owner(home);
  const lease = Date.parse(o.leaseUntil) - Date.parse(o.at);
  assert.ok(lease >= 4900 && lease <= 5100, `lease ${lease} ms`);
  free();
  await p;
});

test("past its lease a holder loses the lock, even with its heartbeat running; the heartbeat stops", async () => {
  const home = join(tmp, "h2");
  let free;
  const hold = new Promise((r) => (free = r));
  const a = withSpecsLock(() => hold, { home, heartbeatMs: 20, leaseMs: 300 });
  await until(() => existsSync(join(home, "specs.lock", "owner.json")));
  const tokenA = owner(home).token;
  await sleep(450);
  const m1 = statSync(join(home, "specs.lock", "owner.json")).mtimeMs;
  await sleep(120);
  assert.equal(
    statSync(join(home, "specs.lock", "owner.json")).mtimeMs,
    m1,
    "no beats past the lease",
  );
  let tokenB = null;
  const t0 = Date.now();
  await withSpecsLock(
    async () => {
      tokenB = owner(home).token;
    },
    { home, waitMs: 3000, leaseGraceMs: 0 },
  );
  assert.ok(tokenB && tokenB !== tokenA, "a new holder took it");
  assert.ok(Date.now() - t0 < 2000, "no wait for the 120 s heartbeat staleness");
  free();
  await a; // the old holder's late release must not throw or delete anything new
});

test("a waiter still honours a live lease", async () => {
  const home = join(tmp, "h3");
  let free;
  const hold = new Promise((r) => (free = r));
  const a = withSpecsLock(() => hold, { home, heartbeatMs: 20, leaseMs: 10_000 });
  await until(() => existsSync(join(home, "specs.lock", "owner.json")));
  await assert.rejects(
    withSpecsLock(async () => {}, { home, waitMs: 300, pollMs: 20, leaseGraceMs: 0 }),
    /could not acquire specs lock/,
  );
  free();
  await a;
});

test("git under the lock: runs to the lease's deadline, never auto gc; outside it, no deadline", async () => {
  const home = join(tmp, "h4");
  const seen = [];
  const gitRun = (args, opts) => (
    seen.push({ args, opts }),
    Promise.resolve({ code: 0, stdout: "", stderr: "" })
  );
  await exec("git", ["status"], { gitRun });
  let until0;
  await withSpecsLock(
    async () => {
      until0 = Date.parse(owner(home).leaseUntil);
      await exec("git", ["commit", "-m", "x"], { gitRun });
    },
    { home, leaseMs: 4000 },
  );
  assert.equal(seen[0].opts.deadline, undefined);
  assert.equal(seen[1].opts.deadline, until0);
  for (const s of seen) assert.deepEqual(s.args.slice(0, GIT_NO_AUTO_GC.length), GIT_NO_AUTO_GC);
  assert.deepEqual(GIT_NO_AUTO_GC, ["-c", "gc.auto=0", "-c", "maintenance.auto=false"]);
  assert.deepEqual(seen[1].args.slice(GIT_NO_AUTO_GC.length), ["commit", "-m", "x"]);
});

test("git under a spent lease is not started", async () => {
  const home = join(tmp, "h5");
  let called = 0;
  const gitRun = () => (called++, Promise.resolve({ code: 0, stdout: "", stderr: "" }));
  let r;
  await withSpecsLock(
    async () => {
      await sleep(250);
      r = await exec("git", ["commit"], { gitRun });
    },
    { home, leaseMs: 200 },
  );
  assert.equal(called, 0);
  assert.equal(r.code, 124);
  assert.match(r.stderr, /lease/);
});

test("runGit: a deadline caps the timeout, and a passed one never spawns", async () => {
  let spawned = 0;
  const spawn = () => {
    spawned++;
    return new EventEmitter();
  };
  await assert.rejects(
    runGit(["status"], { spawn, deadline: Date.now() - 1 }),
    (e) => e.code === "GIT_TIMEOUT",
  );
  assert.equal(spawned, 0);
  const t0 = Date.now();
  await assert.rejects(
    runGit(["-e", "setTimeout(()=>{},1e9)"], {
      cmd: process.execPath,
      timeoutMs: 60_000,
      deadline: Date.now() + 300,
    }),
    (e) => e.code === "GIT_TIMEOUT",
  );
  assert.ok(Date.now() - t0 < 10_000, "killed at the deadline, not the 60 s timeout");
});

test("a git killed under the lock: the index.lock it left is removed; an older one, or outside the lock, stays", async () => {
  const home = join(tmp, "h6");
  const store = join(tmp, "store6");
  mkdirSync(join(store, ".git"), { recursive: true });
  const lock = join(store, ".git", "index.lock");
  const killedAfterWritingLock = () => {
    writeFileSync(lock, "x");
    return Promise.reject(
      Object.assign(new Error("git timed out after 5ms"), { code: "GIT_TIMEOUT" }),
    );
  };
  // outside the lock: not ours to judge
  await exec("git", ["commit"], { cwd: store, gitRun: killedAfterWritingLock });
  assert.equal(existsSync(lock), true);
  // under the lock, but the lock file predates the call: someone else's
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  await withSpecsLock(
    async () => {
      const r = await exec("git", ["commit"], {
        cwd: store,
        gitRun: () =>
          Promise.reject(Object.assign(new Error("timed out"), { code: "GIT_TIMEOUT" })),
      });
      assert.notEqual(r.code, 0);
    },
    { home },
  );
  assert.equal(existsSync(lock), true);
  // under the lock, written during our killed call: ours, removed
  await withSpecsLock(
    async () => {
      const r = await exec("git", ["commit"], { cwd: store, gitRun: killedAfterWritingLock });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /removed the index\.lock/);
    },
    { home },
  );
  assert.equal(existsSync(lock), false);
});

// R-875 F1: the lease hands the lock over at its end whether or not the old holder's kill has
// settled. A late-settling kill must not take the successor's index.lock for its own.
test("a kill that settles after the lease: a successor's index.lock is left alone", async () => {
  const home = join(tmp, "h7");
  const store = join(tmp, "store7");
  mkdirSync(join(store, ".git"), { recursive: true });
  const lock = join(store, ".git", "index.lock");
  let r;
  await withSpecsLock(
    async () => {
      r = await exec("git", ["commit"], {
        cwd: store,
        // our git is killed, but the rejection arrives 1.5 s after the lease: by then a successor
        // took the specs lock and its own git wrote index.lock
        gitRun: () =>
          new Promise((_, rej) =>
            setTimeout(() => {
              writeFileSync(lock, "the successor's index");
              rej(Object.assign(new Error("git timed out"), { code: "GIT_TIMEOUT" }));
            }, 1800),
          ),
      });
    },
    { home, leaseMs: 300 },
  );
  assert.equal(existsSync(lock), true, "the successor's lock survives");
  assert.doesNotMatch(r.stderr, /removed the index\.lock/);
});

// R-875 MINOR: a hold whose lease is nearly spent must not start editing files it cannot commit.
test("fenceWrites: refuses inside a hold with too little lease left; fine with time left or outside", async () => {
  fenceWrites("outside any hold"); // no throw
  await withSpecsLock(async () => fenceWrites("plenty of lease"), { home: join(tmp, "h8") });
  await assert.rejects(
    withSpecsLock(async () => fenceWrites("the events file"), {
      home: join(tmp, "h9"),
      leaseMs: WRITE_FENCE_MS - 1000,
    }),
    /lease.*the events file not written/,
  );
});
