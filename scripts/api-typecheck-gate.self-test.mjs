// node scripts/api-typecheck-gate.self-test.mjs   (fix/one-api-typecheck-at-a-time)
// Pins the API type-check gate: one per machine (a second one waits), a free-RAM floor, a wait line every 30 s,
// a dead holder's lock is broken, past the max wait it fails (exit 75) and never skips, and the ratchet enters it
// before it spawns the worker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_MIN_FREE_GB,
  GATE_TIMEOUT_EXIT_CODE,
  LOCK_NAME,
  WAIT_LINE_MS,
  enterApiTypecheckGate,
  locksDir,
  maxWaitMs,
  minFreeBytes,
  needsGate,
} from "./lib/api-typecheck-gate.mjs";
import { bootStamp, ownerPath } from "./lib/mkdir-lock.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GATE_URL = pathToFileURL(join(ROOT, "scripts", "lib", "api-typecheck-gate.mjs")).href;
const GB = 1024 ** 3;
const PLENTY = () => 64 * GB;
const tmp = () => mkdtempSync(join(os.tmpdir(), "rf-api-gate-"));

/** A fake clock: sleep advances it. */
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
}

test("the floor is 12 GB, the wait line every 30 s; env moves the floor, the lock dir and the max wait", () => {
  assert.equal(DEFAULT_MIN_FREE_GB, 12);
  assert.equal(WAIT_LINE_MS, 30_000);
  assert.equal(minFreeBytes({}), 12 * GB);
  assert.equal(minFreeBytes({ RF_API_TYPECHECK_MIN_FREE_GB: "4" }), 4 * GB);
  for (const bad of ["", "abc", "-1"])
    assert.equal(minFreeBytes({ RF_API_TYPECHECK_MIN_FREE_GB: bad }), 12 * GB, bad);
  assert.equal(locksDir({}, "/home/x"), join("/home/x", ".routeflow", "locks"));
  assert.equal(locksDir({ RF_LOCKS_DIR: "/t" }, "/home/x"), "/t");
  assert.equal(maxWaitMs({}), 180 * 60_000);
  assert.equal(maxWaitMs({ RF_API_TYPECHECK_MAX_WAIT_MIN: "2" }), 120_000);
});

test("CI and RF_API_TYPECHECK_GATE=off skip the gate without touching the lock", async () => {
  assert.equal(needsGate({}), true);
  for (const env of [{ CI: "true" }, { RF_API_TYPECHECK_GATE: "off" }]) {
    assert.equal(needsGate(env), false);
    const g = await enterApiTypecheckGate({
      env,
      tryLock: () => assert.fail("must not lock"),
      free: () => assert.fail("must not read RAM"),
    });
    assert.equal(g.ok, true);
    assert.ok(g.skipped);
  }
});

test("a second type check WAITS behind a held lock, printing one line every 30 s, then runs", async () => {
  const c = clock();
  const lines = [];
  let tries = 0;
  const g = await enterApiTypecheckGate({
    env: {},
    dir: tmp(),
    ...c,
    log: (l) => lines.push(l),
    free: PLENTY,
    tryLock: () => ++tries > 48, // busy for 47 polls x 2 s = 94 s
  });
  assert.equal(g.ok, true);
  assert.equal(tries, 49);
  assert.equal(lines.length, 4, lines.join("\n")); // at 0, 30, 60 and 90 s
  assert.match(lines[0], /waiting for the API type check already running/);
  assert.match(lines[3], /Waited 90 s/);
});

test("with the lock held it waits for 12 GB free, printing every 30 s, then runs", async () => {
  const c = clock();
  const lines = [];
  const start = c.now();
  const g = await enterApiTypecheckGate({
    env: {},
    dir: tmp(),
    ...c,
    log: (l) => lines.push(l),
    free: () => (c.now() - start < 70_000 ? 5 * GB : 13 * GB),
    tryLock: () => true,
  });
  assert.equal(g.ok, true);
  assert.equal(lines.length, 3, lines.join("\n"));
  assert.match(lines[0], /waiting for free RAM: 5\.0 GB free, the floor is 12\.0 GB/);
  // Exactly at the floor is enough.
  const at = await enterApiTypecheckGate({
    env: {},
    dir: tmp(),
    ...clock(),
    free: () => 12 * GB,
    tryLock: () => true,
  });
  assert.equal(at.ok, true);
});

test("past the max wait it FAILS with exit 75 and says the check did not run (never a skip)", async () => {
  const env = { RF_API_TYPECHECK_MAX_WAIT_MIN: "1" };
  const busy = await enterApiTypecheckGate({
    env,
    dir: tmp(),
    ...clock(),
    log: () => {},
    free: PLENTY,
    tryLock: () => false,
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.code, GATE_TIMEOUT_EXIT_CODE);
  assert.match(busy.reason, /the type check did NOT run \(exit 75\)/);
  // A RAM timeout releases the lock it took.
  const dir = tmp();
  const low = await enterApiTypecheckGate({ env, dir, ...clock(), log: () => {}, free: () => GB });
  assert.equal(low.ok, false);
  assert.match(low.reason, /12\.0 GB of free RAM/);
  assert.equal(
    existsSync(join(dir, LOCK_NAME)),
    false,
    "the lock must be released on a RAM timeout",
  );
});

test("the real lock: owner.json holds the pid and a start stamp; release removes it", async () => {
  const dir = tmp();
  const g = await enterApiTypecheckGate({ env: {}, dir, free: PLENTY });
  assert.equal(g.ok, true);
  const owner = JSON.parse(readFileSync(ownerPath(join(dir, LOCK_NAME)), "utf8"));
  assert.equal(owner.pid, process.pid);
  assert.ok(Math.abs(owner.at - Date.now()) < 60_000, "start stamp");
  g.release();
  assert.equal(existsSync(join(dir, LOCK_NAME)), false);
});

test("a lock whose pid is gone is broken and taken at once", async () => {
  const dir = tmp();
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  mkdirSync(join(dir, LOCK_NAME), { recursive: true });
  writeFileSync(
    ownerPath(join(dir, LOCK_NAME)),
    JSON.stringify({ pid: dead, token: "old", at: Date.now() - 5000, bootAt: bootStamp() }),
  );
  const lines = [];
  const g = await enterApiTypecheckGate({
    env: {},
    dir,
    free: PLENTY,
    log: (l) => lines.push(l),
    pollMs: 20,
  });
  assert.equal(g.ok, true);
  assert.equal(lines.length <= 1, true, lines.join("\n"));
  g.release();
});

test("two real processes: the second waits for the first, names its pid, and runs after it exits", async () => {
  const dir = tmp();
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { enterApiTypecheckGate } = await import(${JSON.stringify(GATE_URL)});
       const g = await enterApiTypecheckGate({ free: () => 64 * 1024 ** 3 });
       console.log("HELD"); setTimeout(() => { g.release(); process.exit(0); }, 2500);`,
    ],
    { env: { ...process.env, CI: "", RF_LOCKS_DIR: dir }, stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    await new Promise((res, rej) => {
      holder.stdout.on("data", (d) => String(d).includes("HELD") && res());
      holder.on("exit", (code) => rej(new Error(`holder exited ${code} before holding`)));
    });
    const lines = [];
    const t0 = Date.now();
    const g = await enterApiTypecheckGate({
      env: {},
      dir,
      free: PLENTY,
      log: (l) => lines.push(l),
      pollMs: 100,
      waitLineMs: 1000,
    });
    assert.equal(g.ok, true);
    assert.ok(Date.now() - t0 >= 1500, `it must have waited (${Date.now() - t0} ms)`);
    assert.ok(lines.length >= 1);
    assert.match(lines[0], new RegExp(`pid ${holder.pid}, started `));
    g.release();
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the ratchet enters the gate before it spawns the worker, exits non-zero on a gate failure, and releases", () => {
  const src = readFileSync(join(ROOT, "apps", "api", "scripts", "check-types-ratchet.mjs"), "utf8");
  const enter = src.indexOf("await enterApiTypecheckGate()");
  const spawnAt = src.indexOf("spawnSync(process.execPath, [heapFlag, WORKER");
  const release = src.indexOf("gate.release()");
  assert.ok(enter > 0, "the ratchet must call enterApiTypecheckGate()");
  assert.ok(spawnAt > enter, "the gate must come before the worker spawn");
  assert.ok(release > spawnAt, "release after the worker");
  assert.match(
    src,
    /if \(!gate\.ok\) \{\s*console\.error\(gate\.reason\);\s*process\.exit\(gate\.code\);/,
  );
  // The gate is on the plain path, so it applies inside a held heavy slot (RF_HEAVY_SLOT_TOKEN) too.
  assert.ok(enter > src.indexOf("if (needsHeavySlot(process.env))"));
});
