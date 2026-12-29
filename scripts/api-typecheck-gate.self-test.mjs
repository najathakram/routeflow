// node scripts/api-typecheck-gate.self-test.mjs   (fix/one-api-typecheck-at-a-time)
// Pins the API type-check gate: one per machine (a second one waits), a per-machine free-RAM floor (R-466), a wait line every 30 s,
// a dead holder's lock is broken, past the max wait it fails (exit 75) and never skips, and the ratchet enters it
// before it spawns the worker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FLOOR_ENV,
  MAX_DEFAULT_FLOOR_GB,
  GATE_TIMEOUT_EXIT_CODE,
  LOCK_BUSY_EXIT_CODE,
  LOCK_NAME,
  OWN_SLOT_ENV,
  WAIT_LINE_MS,
  enterApiTypecheckGate,
  locksDir,
  maxWaitMs,
  freeFloor,
  needsGate,
  ramWaitMs,
  waitBeforeSlot,
} from "./lib/api-typecheck-gate.mjs";
import { withHeavySlot } from "./lib/heavy-slot.mjs";
import { bootStamp, ownerPath } from "./lib/mkdir-lock.mjs";
import { RATCHET_SLOT_LABEL, runInOwnSlot } from "../apps/api/scripts/lib/check-types-slot.mjs";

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

/** A fixed 12 GB floor, so the waiting cases read the same on any machine. */
const FLOOR12 = () => ({ bytes: 12 * GB, source: "test floor", notes: [] });
const noLimits = () => {
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};

test("the wait line is every 30 s; env moves the lock dir and the max wait", () => {
  assert.equal(WAIT_LINE_MS, 30_000);
  assert.equal(locksDir({}, "/home/x"), join("/home/x", ".routeflow", "locks"));
  assert.equal(locksDir({ RF_LOCKS_DIR: "/t" }, "/home/x"), "/t");
  assert.equal(maxWaitMs({}), 180 * 60_000);
  assert.equal(maxWaitMs({ RF_API_TYPECHECK_MAX_WAIT_MIN: "2" }), 120_000);
});

test("R-466: the default floor is min(12 GB, 0.4 x total RAM): 12 on 64 GB, 6.4 on 16 GB, 3.2 on 8 GB", () => {
  assert.equal(MAX_DEFAULT_FLOOR_GB, 12);
  const at = (totalGb) => freeFloor({ env: {}, totalBytes: totalGb * GB, readFile: noLimits });
  assert.equal(at(64).bytes, 12 * GB);
  assert.equal(at(16).bytes, 0.4 * 16 * GB);
  assert.equal(at(8).bytes, 0.4 * 8 * GB);
  for (const t of [8, 16, 64])
    assert.ok(at(t).bytes < t * GB, `the floor must be reachable on ${t} GB`);
  assert.equal(at(16).source, "default min(12 GB, 0.4 x 16.0 GB total)");
  assert.deepEqual(at(16).notes, []);
});

test("R-466: the env override wins over limits.json and the default; limits.json wins over the default", () => {
  const limits = () => JSON.stringify({ typecheckMinFreeGb: 5 });
  const env = freeFloor({ env: { [FLOOR_ENV]: "2.5" }, totalBytes: 64 * GB, readFile: limits });
  assert.equal(env.bytes, 2.5 * GB);
  assert.equal(env.source, "RF_TYPECHECK_MIN_FREE_GB=2.5");
  const file = freeFloor({
    env: {},
    totalBytes: 64 * GB,
    limitsPath: "/m/limits.json",
    readFile: limits,
  });
  assert.equal(file.bytes, 5 * GB);
  assert.equal(file.source, "/m/limits.json typecheckMinFreeGb");
  // The default limits path is the heavy-slot dir's limits.json (RF_HEAVY_SLOT_DIR honoured).
  let read = null;
  freeFloor({
    env: { RF_HEAVY_SLOT_DIR: "/hs" },
    totalBytes: 64 * GB,
    readFile: (f) => ((read = f), noLimits()),
  });
  assert.equal(read, join("/hs", "limits.json"));
});

test("R-466: a bad env or config value falls back with a note, never blocks", () => {
  const def = 12 * GB;
  for (const raw of ["abc", "-1", "NaN"]) {
    const f = freeFloor({ env: { [FLOOR_ENV]: raw }, totalBytes: 64 * GB, readFile: noLimits });
    assert.equal(f.bytes, def, raw);
    assert.match(f.notes[0], new RegExp(`RF_TYPECHECK_MIN_FREE_GB="${raw}" is not a number`));
  }
  for (const [text, why] of [
    ["{not json", /is not valid JSON/],
    ['{"typecheckMinFreeGb":"lots"}', /typecheckMinFreeGb="lots" is not a number/],
    ['{"typecheckMinFreeGb":-3}', /typecheckMinFreeGb=-3 is not a number/],
  ]) {
    const f = freeFloor({
      env: {},
      totalBytes: 64 * GB,
      limitsPath: "/m/limits.json",
      readFile: () => text,
    });
    assert.equal(f.bytes, def, text);
    assert.match(f.source, /^default/);
    assert.match(f.notes[0], why);
  }
  // A bad env value falls to a good limits.json, not straight to the default.
  const chain = freeFloor({
    env: { [FLOOR_ENV]: "x" },
    totalBytes: 64 * GB,
    readFile: () => '{"typecheckMinFreeGb":4}',
  });
  assert.equal(chain.bytes, 4 * GB);
  // A file without the key is not a note.
  assert.deepEqual(freeFloor({ env: {}, totalBytes: 64 * GB, readFile: () => "{}" }).notes, []);
});

test("R-466: a 16 GB machine with 6.5 GB free STARTS; a 64 GB machine with 10 GB free WAITS (floor and source printed)", async () => {
  const floorOf = (totalGb) => () =>
    freeFloor({ env: {}, totalBytes: totalGb * GB, readFile: noLimits });
  const mini = [];
  const m = await enterApiTypecheckGate({
    env: {},
    dir: tmp(),
    ...clock(),
    log: (l) => mini.push(l),
    tryLock: () => true,
    free: () => 6.5 * GB,
    floorInfo: floorOf(16),
  });
  assert.equal(m.ok, true);
  assert.deepEqual(mini, [], "no wait on the 16 GB machine");
  const c = clock();
  const start = c.now();
  const pc = [];
  const g = await enterApiTypecheckGate({
    env: {},
    dir: tmp(),
    ...c,
    log: (l) => pc.push(l),
    tryLock: () => true,
    free: () => (c.now() - start < 40_000 ? 10 * GB : 12 * GB),
    floorInfo: floorOf(64),
  });
  assert.equal(g.ok, true);
  assert.equal(pc.length, 2, pc.join("\n"));
  assert.ok(
    pc[0].includes("10.0 GB free, the floor is 12.0 GB (default min(12 GB, 0.4 x 64.0 GB total))"),
    pc[0],
  );
});

test("R-466: an 8 GB machine is never blocked forever: the default floor is always reachable and it starts", async () => {
  // For every machine size, the default floor sits well below total RAM, so freeing memory always lets it start.
  for (const totalGb of [2, 4, 8, 12, 16, 24, 32, 64, 128]) {
    const f = freeFloor({ env: {}, totalBytes: totalGb * GB, readFile: noLimits });
    assert.ok(f.bytes <= 0.4 * totalGb * GB + 1, `${totalGb} GB: floor ${f.bytes / GB} GB`);
    assert.ok(f.bytes < totalGb * GB, `${totalGb} GB: the floor must be below total RAM`);
  }
  // An 8 GB machine with 3.5 GB free (floor 3.2) starts at once: no wait line, no timeout.
  const lines = [];
  const g = await enterApiTypecheckGate({
    env: {},
    dir: tmp(),
    ...clock(),
    log: (l) => lines.push(l),
    tryLock: () => true,
    free: () => 3.5 * GB,
    floorInfo: () => freeFloor({ env: {}, totalBytes: 8 * GB, readFile: noLimits }),
  });
  assert.equal(g.ok, true);
  assert.deepEqual(lines, []);
  // Under its normal lanes it may dip below 3.2 GB; it waits, and starts the moment 3.2 GB frees up.
  const c = clock();
  const t0 = c.now();
  const busy = await enterApiTypecheckGate({
    env: {},
    dir: tmp(),
    ...c,
    log: () => {},
    tryLock: () => true,
    free: () => (c.now() - t0 < 10 * 60_000 ? 2 * GB : 3.2 * GB),
    floorInfo: () => freeFloor({ env: {}, totalBytes: 8 * GB, readFile: noLimits }),
  });
  assert.equal(busy.ok, true);
  assert.ok(
    c.now() - t0 < 11 * 60_000,
    "it starts once the floor is free, long before the 180 min max wait",
  );
});

test("R-466: a bad value's note is printed once when the gate starts", async () => {
  const lines = [];
  const g = await enterApiTypecheckGate({
    env: { [FLOOR_ENV]: "abc" },
    dir: tmp(),
    ...clock(),
    log: (l) => lines.push(l),
    tryLock: () => true,
    free: PLENTY,
  });
  assert.equal(g.ok, true);
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /note: RF_TYPECHECK_MIN_FREE_GB="abc" is not a number of GB >= 0; ignored/,
  );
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
    floorInfo: FLOOR12,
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
    floorInfo: FLOOR12,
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
  const low = await enterApiTypecheckGate({
    env,
    dir,
    ...clock(),
    log: () => {},
    free: () => GB,
    floorInfo: FLOOR12,
  });
  assert.equal(low.ok, false);
  assert.match(low.reason, /not enough free RAM for api check-types: 1\.0 GB < floor 12\.0 GB/);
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
  // W-1609 B2: the workers are spawned inside runChunks (lib/check-types-chunks.mjs), one per chunk.
  const spawnAt = src.indexOf("runChunks({ worker: WORKER");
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

// Mac 12-02: `heavy-slot run -- npm run check-types -w apps/api` held the heavy slot for 39 min while the ratchet inside
// waited for free RAM (4.4 GB free, floor 6.4 GB) and 7 queued jobs, 2 pushes among them, starved.
test("the free-RAM wait is bounded: RF_API_TYPECHECK_RAM_WAIT_MIN, default 10 min", () => {
  assert.equal(ramWaitMs({}), 10 * 60_000);
  assert.equal(ramWaitMs({ RF_API_TYPECHECK_RAM_WAIT_MIN: "0.5" }), 30_000);
  for (const bad of ["", "0", "-3", "x"])
    assert.equal(ramWaitMs({ RF_API_TYPECHECK_RAM_WAIT_MIN: bad }), 10 * 60_000, bad);
});

test("below the floor the gate gives up at the RAM bound (not the 180 min max wait), loud, and frees its lock", async () => {
  const c = clock();
  const t0 = c.now();
  const dir = tmp();
  const g = await enterApiTypecheckGate({
    env: {},
    dir,
    ...c,
    log: () => {},
    free: () => 4.4 * GB,
    floorInfo: FLOOR12,
  });
  assert.equal(g.ok, false);
  assert.equal(g.code, GATE_TIMEOUT_EXIT_CODE);
  assert.match(
    g.reason,
    /^api-typecheck: not enough free RAM for api check-types: 4\.4 GB < floor 12\.0 GB \(test floor\)/,
  );
  assert.match(g.reason, /the type check did NOT run \(exit 75\)/);
  assert.match(g.reason, /RF_API_TYPECHECK_RAM_WAIT_MIN/);
  const waited = c.now() - t0;
  assert.ok(waited >= 10 * 60_000 && waited < 11 * 60_000, `gave up after ${waited} ms`);
  assert.equal(existsSync(join(dir, LOCK_NAME)), false, "the lock must be released");
});

test("inside a held heavy slot, a below-floor type check times out and a queued slot job is not starved", async () => {
  const slotDir = tmp();
  const IDLE = async () => ({ cpuPct: 0, memPct: 0 });
  const opts = (label) => ({
    label,
    branch: "t",
    dir: slotDir,
    env: {},
    pollMs: 20,
    heartbeatMs: 200,
    maxCpuPct: 100,
    maxMemPct: 100,
    sampleLoad: IDLE,
    log: () => {},
  });
  let stop = false;
  const sleep = async (ms) => {
    if (stop) throw new Error("test guard stopped the wait");
    await new Promise((r) => setTimeout(r, ms));
  };
  const order = [];
  let gate;
  const outer = withHeavySlot(opts("types"), async () => {
    gate = await enterApiTypecheckGate({
      env: { RF_API_TYPECHECK_RAM_WAIT_MIN: "0.02" },
      dir: tmp(),
      sleep,
      log: () => {},
      free: () => 4.4 * GB,
      floorInfo: FLOOR12,
      pollMs: 20,
    });
    order.push("gate-returned");
    return gate.ok ? 0 : gate.code;
  });
  const t0 = Date.now();
  while (!readdirSync(slotDir).some((n) => n.endsWith(".lock")) && Date.now() - t0 < 5000)
    await new Promise((r) => setTimeout(r, 10));
  const second = withHeavySlot({ ...opts("push"), maxWaitMs: 30_000 }, async () => {
    order.push("second-ran");
    return 0;
  });
  let timer;
  const guard = new Promise((r) => (timer = setTimeout(() => r("STARVED"), 15_000)));
  const res = await Promise.race([Promise.all([outer, second]), guard]);
  clearTimeout(timer);
  stop = true;
  await Promise.allSettled([outer, second]);
  assert.notEqual(res, "STARVED", "the queued job starved behind the RAM wait for 15 s");
  assert.deepEqual(res, [GATE_TIMEOUT_EXIT_CODE, 0]);
  assert.match(gate.reason, /not enough free RAM for api check-types: 4\.4 GB < floor 12\.0 GB/);
  assert.deepEqual(order, ["gate-returned", "second-ran"]);
});

test("waitBeforeSlot: holds nothing, waits up to the max wait, then fails loud; skips in CI or with the gate off", async () => {
  for (const env of [{ CI: "1" }, { RF_API_TYPECHECK_GATE: "off" }]) {
    const r = await waitBeforeSlot({
      env,
      dir: tmp(),
      ...clock(),
      log: () => {},
      free: () => GB,
      floorInfo: FLOOR12,
    });
    assert.equal(r.ok, true, JSON.stringify(env));
  }
  const lines = [];
  let n = 0;
  const ok = await waitBeforeSlot({
    env: {},
    dir: tmp(),
    ...clock(),
    log: (l) => lines.push(l),
    free: () => (++n < 40 ? 4 * GB : 13 * GB),
    floorInfo: FLOOR12,
  });
  assert.equal(ok.ok, true);
  assert.match(
    lines[0],
    /api-typecheck: waiting for free RAM before taking a heavy slot: 4\.0 GB free, the floor is 12\.0 GB/,
  );
  const c = clock();
  const t0 = c.now();
  const low = await waitBeforeSlot({
    env: {},
    dir: tmp(),
    ...c,
    log: () => {},
    free: () => GB,
    floorInfo: FLOOR12,
  });
  assert.equal(low.ok, false);
  assert.equal(low.code, GATE_TIMEOUT_EXIT_CODE);
  assert.match(low.reason, /not enough free RAM for api check-types: 1\.0 GB < floor 12\.0 GB/);
  assert.ok(
    c.now() - t0 >= 180 * 60_000,
    "the pre-slot wait holds nothing, so it may use the whole max wait",
  );
});

test("the ratchet waits for RAM BEFORE it takes its own slot, and takes none when RAM never comes", async () => {
  const calls = [];
  const code = await runInOwnSlot({
    env: {},
    log: () => {},
    waitBeforeSlot: async () => (calls.push("ram"), { ok: true }),
    withSlot: async (o, fn) => (calls.push(`slot:${o.label}`), fn()),
    runChild: async () => (calls.push("child"), 0),
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, ["ram", `slot:${RATCHET_SLOT_LABEL}`, "child"]);
  const calls2 = [];
  const logged = [];
  const code2 = await runInOwnSlot({
    env: {},
    log: (l) => logged.push(l),
    waitBeforeSlot: async () => ({
      ok: false,
      code: 75,
      reason: "api-typecheck: not enough free RAM ...",
    }),
    withSlot: async () => (calls2.push("slot"), 0),
    runChild: async () => (calls2.push("child"), 0),
  });
  assert.equal(code2, 75);
  assert.deepEqual(calls2, []);
  assert.deepEqual(logged, ["api-typecheck: not enough free RAM ..."]);
  const src = readFileSync(join(ROOT, "apps", "api", "scripts", "check-types-ratchet.mjs"), "utf8");
  assert.match(src, /runInOwnSlot\(\{[\s\S]*waitBeforeSlot,[\s\S]*withSlot: withHeavySlot,/);
});

// W-2633: a check that waits for another check's lock must hold no heavy slot (12-22: 3 of 4 slots only waited).
const writeOwner = (dir, owner) => {
  mkdirSync(join(dir, LOCK_NAME), { recursive: true });
  writeFileSync(
    ownerPath(join(dir, LOCK_NAME)),
    JSON.stringify({ pid: process.pid, token: "t", at: Date.now(), bootAt: bootStamp(), ...owner }),
  );
};

test("a held lock is waited for BEFORE the slot is asked for, one line every 30 s", async () => {
  const dir = tmp();
  writeOwner(dir);
  const c = clock();
  const t0 = c.now();
  const events = [];
  const lines = [];
  const code = await runInOwnSlot({
    env: {},
    waitBeforeSlot: () =>
      waitBeforeSlot({
        env: {},
        dir,
        now: c.now,
        sleep: async (ms) => {
          await c.sleep(ms);
          if (c.now() - t0 >= 94_000)
            rmSync(join(dir, LOCK_NAME), { recursive: true, force: true });
        },
        log: (l) => lines.push(l),
        free: PLENTY,
        floorInfo: FLOOR12,
      }),
    withSlot: async (o, fn) => (events.push(`slot at ${(c.now() - t0) / 1000}s`), fn()),
    runChild: async () => 0,
  });
  assert.equal(code, 0);
  assert.deepEqual(events, ["slot at 94s"]);
  assert.equal(lines.length, 4, lines.join("\n")); // at 0, 30, 60 and 90 s
  assert.match(lines[0], /API type check already running \(pid \d+, .*before taking a heavy slot/);
});

test("before the slot: a free lock, a dead holder or an earlier boot's holder is not waited for", async () => {
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  for (const owner of [null, { pid: dead }, { bootAt: bootStamp() - 3_600_000 }]) {
    const dir = tmp();
    if (owner) writeOwner(dir, owner);
    const lines = [];
    const r = await waitBeforeSlot({
      env: {},
      dir,
      ...clock(),
      sleep: async () => assert.fail(`must not wait: ${JSON.stringify(owner)}`),
      log: (l) => lines.push(l),
      free: PLENTY,
      floorInfo: FLOOR12,
    });
    assert.equal(r.ok, true);
    assert.deepEqual(lines, []);
  }
});

test("before the slot: a lock never freed gives up at the max wait, exit 75, the check did not run", async () => {
  const dir = tmp();
  writeOwner(dir);
  const c = clock();
  const t0 = c.now();
  const r = await waitBeforeSlot({
    env: { RF_API_TYPECHECK_MAX_WAIT_MIN: "1" },
    dir,
    ...c,
    log: () => {},
    free: PLENTY,
    floorInfo: FLOOR12,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, GATE_TIMEOUT_EXIT_CODE);
  assert.match(r.reason, /the API type-check lock; the type check did NOT run \(exit 75\)/);
  assert.equal(c.now() - t0, 60_000);
  assert.equal(existsSync(join(dir, LOCK_NAME)), true, "the holder's lock is left alone");
});

// R-4455 B1: every outside waiter sees the lock free at once. Those that lose it must give the slot back.
const SLOT_URL = pathToFileURL(
  join(ROOT, "apps", "api", "scripts", "lib", "check-types-slot.mjs"),
).href;
const HEAVY_URL = pathToFileURL(join(ROOT, "scripts", "lib", "heavy-slot.mjs")).href;

test("two waiters and a holder, real processes: no waiter waits for the lock inside a slot", async () => {
  const locks = tmp();
  const slots = tmp();
  writeFileSync(join(slots, "slots"), "3");
  // The child in the slot: the real gate, then a 1.5 s "type check". CHECK logs like the ratchet does.
  const child = `const { enterApiTypecheckGate } = await import(${JSON.stringify(GATE_URL)});
    const g = await enterApiTypecheckGate({ free: () => 64 * 1024 ** 3, pollMs: 50 });
    if (!g.ok) process.exit(g.code);
    setTimeout(() => { g.release(); console.log("CHECKED"); }, 1500);`;
  const waiter = `const gate = await import(${JSON.stringify(GATE_URL)});
    const { runInOwnSlot } = await import(${JSON.stringify(SLOT_URL)});
    const { spawnAsync, withHeavySlot } = await import(${JSON.stringify(HEAVY_URL)});
    const code = await runInOwnSlot({
      waitBeforeSlot: (o) => gate.waitBeforeSlot({ ...o, free: () => 64 * 1024 ** 3, pollMs: 50 }),
      withSlot: (o, fn) => withHeavySlot({ ...o, branch: "t", dir: ${JSON.stringify(slots)}, env: {},
        pollMs: 20, maxCpuPct: 100, maxMemPct: 100, sampleLoad: async () => ({ cpuPct: 0, memPct: 0 }),
        log: () => {} }, fn),
      runChild: async (extra) => (await spawnAsync(process.execPath,
        ["--input-type=module", "-e", ${JSON.stringify(child)}], { env: { ...process.env, ...extra } })).status,
    });
    process.exit(code);`;
  const env = { ...process.env, CI: "", RF_LOCKS_DIR: locks, RF_API_TYPECHECK_GATE: "" };
  delete env.RF_HEAVY_SLOT_TOKEN;
  delete env.RF_HEAVY_SLOT;
  const run = (args) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", ...args], { env });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    return { p, done: new Promise((res) => p.on("close", (code) => res({ code, out }))) };
  };
  const holder = run([
    `const { enterApiTypecheckGate } = await import(${JSON.stringify(GATE_URL)});
     const g = await enterApiTypecheckGate({ free: () => 64 * 1024 ** 3 });
     console.log("HELD"); setTimeout(() => g.release(), 2500);`,
  ]);
  const all = [holder];
  try {
    await new Promise((res, rej) => {
      holder.p.stdout.on("data", (d) => String(d).includes("HELD") && res());
      holder.p.on("exit", (code) => rej(new Error(`holder exited ${code} before holding`)));
    });
    all.push(run([waiter]), run([waiter]));
    const [, a, b] = await Promise.all(all.map((x) => x.done));
    for (const r of [a, b]) {
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /CHECKED/);
      for (const line of r.out.split("\n").filter((l) => /already running/.test(l)))
        assert.match(line, /before taking a heavy slot/, `waited inside a slot:\n${r.out}`);
    }
  } finally {
    for (const x of all) x.p.kill();
    for (const d of [locks, slots]) rmSync(d, { recursive: true, force: true });
  }
});

test("the own-slot child tries the lock once; busy is its own exit code, never a wait", async () => {
  let tries = 0;
  const g = await enterApiTypecheckGate({
    env: { [OWN_SLOT_ENV]: "1" },
    dir: tmp(),
    ...clock(),
    sleep: async () => assert.fail("must not wait inside the slot"),
    log: () => {},
    free: PLENTY,
    tryLock: () => (tries++, false),
  });
  assert.equal(g.ok, false);
  assert.equal(g.code, LOCK_BUSY_EXIT_CODE);
  assert.equal(tries, 1);
});

test("a busy lock gives the slot back, waits 1-2 s, keeps one start time and never leaks the code", async () => {
  const starts = [];
  const pauses = [];
  const results = [LOCK_BUSY_EXIT_CODE, LOCK_BUSY_EXIT_CODE, 0];
  let slots = 0;
  const code = await runInOwnSlot({
    env: {},
    now: () => 5_000,
    sleep: async (ms) => void pauses.push(ms),
    log: () => {},
    waitBeforeSlot: async ({ start }) => (starts.push(start), { ok: true }),
    withSlot: async (o, fn) => (slots++, fn()),
    runChild: async (extra) => {
      assert.deepEqual(extra, { [OWN_SLOT_ENV]: "1" });
      return results.shift();
    },
  });
  assert.equal(code, 0);
  assert.equal(slots, 3);
  assert.deepEqual(starts, [5_000, 5_000, 5_000]);
  assert.equal(pauses.length, 2);
  for (const ms of pauses) assert.ok(ms >= 1000 && ms <= 2000, `${ms} ms`);
  const src = readFileSync(join(ROOT, "apps", "api", "scripts", "check-types-ratchet.mjs"), "utf8");
  assert.match(src, /env: \{ \.\.\.process\.env, \.\.\.childEnv \}/);
});

test("the max wait is one total: a start long ago gives up even with the lock free", async () => {
  const c = clock();
  const r = await waitBeforeSlot({
    env: { RF_API_TYPECHECK_MAX_WAIT_MIN: "1" },
    dir: tmp(),
    ...c,
    start: c.now() - 60_000,
    log: () => {},
    free: PLENTY,
    floorInfo: FLOOR12,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, GATE_TIMEOUT_EXIT_CODE);
});

// W-3563: the ratchet's real loop and the real line (own folders). A stranger queues in the turn that is lost.
const ownSlotRun = (slots, locks, runChild, sleep = (ms) => pause(ms / 20)) =>
  runInOwnSlot({
    env: { RF_LOCKS_DIR: locks },
    log: () => {},
    sleep,
    waitBeforeSlot: (o) =>
      waitBeforeSlot({ ...o, free: PLENTY, floorInfo: FLOOR12, pollMs: 10, log: () => {} }),
    withSlot: (o, fn) => withHeavySlot({ ...lineOpts(slots), ...o }, fn),
    runChild,
  });
const lineOpts = (dir) => ({
  dir,
  env: {},
  branch: "t",
  pollMs: 10,
  maxCpuPct: 100,
  maxMemPct: 100,
  log: () => {},
});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok) => {
  for (const end = Date.now() + 5_000; !ok(); await pause(5))
    if (Date.now() > end) throw new Error(`never true: ${ok}`);
};
const queued = (dir) => (existsSync(join(dir, "queue")) ? readdirSync(join(dir, "queue")) : []);
const holdTypecheckLock = (locks) => {
  const lock = join(locks, "api-typecheck.lock");
  mkdirSync(lock);
  writeFileSync(
    ownerPath(lock),
    JSON.stringify({ pid: process.pid, at: Date.now(), bootAt: bootStamp() }),
  );
  return () => rmSync(lock, { recursive: true });
};

test("W-3563: a type check that lost the lock (77) goes back to the FRONT of the line", async () => {
  const [slots, locks] = [tmp(), tmp()];
  const ran = [];
  let stranger;
  let tries = 0;
  let started = 0;
  try {
    const child = async () => {
      ran.push(`check ${++tries}`);
      if (tries > 1) return 0;
      // While this turn is being lost, two ordinary jobs queue up. Either may go first: same millisecond.
      stranger = ["job 1", "job 2"].map((label) =>
        withHeavySlot({ ...lineOpts(slots), label }, async () => {
          // The first holds the slot until the type check and the other job are both in the line.
          if (++started === 1) await until(() => queued(slots).length === 2);
          ran.push("job");
          return 0;
        }),
      );
      return LOCK_BUSY_EXIT_CODE;
    };
    // The type check asks again only once a job holds the slot, however slow the machine.
    const code = await ownSlotRun(slots, locks, child, () => until(() => started));
    await Promise.all(stranger);
    assert.equal(code, 0);
    assert.deepEqual(ran, ["check 1", "job", "check 2", "job"]);
  } finally {
    for (const d of [slots, locks]) rmSync(d, { recursive: true, force: true });
  }
});

test("W-3563: a queued type check leaves the line while another holds the lock, and blocks nobody", async () => {
  const [slots, locks] = [tmp(), tmp()];
  const ran = [];
  let endFirst;
  try {
    const first = withHeavySlot({ ...lineOpts(slots), label: "job 1" }, () => {
      ran.push("job 1");
      return new Promise((r) => (endFirst = r));
    });
    await until(() => endFirst);
    const check = ownSlotRun(slots, locks, async () => (ran.push("check"), 0));
    await until(() => queued(slots).length === 1);
    const unlock = holdTypecheckLock(locks); // e.g. a verify that already has its own slot
    await until(() => queued(slots).length === 0); // no ticket: older copies in the line see nothing either
    const second = withHeavySlot({ ...lineOpts(slots), label: "job 2" }, () => ran.push("job 2"));
    endFirst(0);
    await second;
    unlock();
    assert.equal(await check, 0);
    await first;
    assert.deepEqual(ran, ["job 1", "job 2", "check"]);
  } finally {
    endFirst?.(0);
    for (const d of [slots, locks]) rmSync(d, { recursive: true, force: true });
  }
});

test("W-3563: with a slot free, a second type check is not started beside one that just got its slot", async () => {
  const [slots, locks] = [tmp(), tmp()];
  writeFileSync(join(slots, "slots"), "2");
  let running = 0;
  let most = 0;
  const child = async () => {
    most = Math.max(most, ++running); // no lock taken yet: the seconds a real child needs to start
    await pause(200);
    running--;
    return 0;
  };
  try {
    const a = ownSlotRun(slots, locks, child);
    await until(() => running);
    assert.deepEqual(await Promise.all([a, ownSlotRun(slots, locks, child)]), [0, 0]);
    assert.equal(most, 1);
  } finally {
    for (const d of [slots, locks]) rmSync(d, { recursive: true, force: true });
  }
});
