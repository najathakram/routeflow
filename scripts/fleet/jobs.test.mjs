import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execJob, forMachine, loadJobs, runDue, status, writeHeartbeat } from "./jobs.mjs";
import { launch } from "./launcher.mjs";
import { writeAtomic } from "./lib.mjs";
import {
  diskProbe,
  identify,
  machineName,
  opsProbe,
  queueProbe,
  refreshProbe,
  ticketMs,
  watchdogProbe,
} from "./probe.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "jobs-"));
const T0 = Date.parse("2026-11-30T00:00:00Z");
const jobs = [
  { id: "a", command: ["x"], everyMinutes: 5, timeoutSec: 60, machine: "any" },
  { id: "w", command: ["x"], everyMinutes: 5, timeoutSec: 60, machine: "win32" },
];
const okExec = async () => ({ code: 0, out: "fine", timedOut: false });
const readJ = (f) => JSON.parse(fs.readFileSync(f, "utf8"));

test("seed jobs file loads, every job has the fields, watchdog-alive is redOnFail", () => {
  const all = loadJobs();
  for (const j of all)
    assert.ok(
      j.id && Array.isArray(j.command) && j.everyMinutes > 0 && j.timeoutSec > 0 && j.machine,
    );
  assert.equal(all.find((j) => j.id === "watchdog-alive").redOnFail, true);
});
test("due job runs, not-due job waits, other-machine job is skipped; job files carry `at`", async () => {
  const dir = tmp();
  let n = 0;
  const exec = async () => (n++, { code: 0, out: "fine", timedOut: false });
  assert.deepEqual(await runDue({ jobs, dir, now: () => T0, exec, platform: "darwin" }), ["a"]);
  assert.deepEqual(
    await runDue({ jobs, dir, now: () => T0 + 60_000, exec, platform: "darwin" }),
    [],
  );
  assert.deepEqual(
    await runDue({ jobs, dir, now: () => T0 + 5 * 60_000, exec, platform: "darwin" }),
    ["a"],
  );
  assert.equal(n, 2);
  assert.equal(readJ(path.join(dir, "jobs", "a.json")).at, new Date(T0 + 5 * 60_000).toISOString());
});
test("a job never overlaps itself; a failing job is recorded", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "jobs", "a.running"), JSON.stringify({ at: T0 }));
  let n = 0;
  const exec = async () => (n++, { code: 1, out: "boom", timedOut: false });
  await runDue({ jobs, dir, now: () => T0 + 1000, exec, platform: "darwin" });
  assert.equal(n, 0);
  await runDue({ jobs, dir, now: () => T0 + 10 * 60_000, exec, platform: "darwin" });
  assert.equal(n, 1);
  assert.equal(readJ(path.join(dir, "jobs", "a.json")).ok, false);
});
test("a hanging job is recorded as timed out", async () => {
  const dir = tmp();
  await runDue({
    jobs,
    dir,
    now: () => T0,
    exec: async () => ({ code: 1, out: "", timedOut: true }),
    platform: "darwin",
  });
  assert.equal(readJ(path.join(dir, "jobs", "a.json")).timedOut, true);
});
test("heartbeat: every run writes scheduler-heartbeat.json {at, ok, overall, checkout, head}", async () => {
  const dir = tmp();
  await runDue({ jobs, dir, now: () => T0, exec: okExec, platform: "darwin" });
  const hb = writeHeartbeat({
    dir,
    jobs,
    now: () => T0,
    platform: "darwin",
    checkout: "C:/x",
    head: "abc",
    check: () => null,
  });
  assert.deepEqual(readJ(path.join(dir, "scheduler-heartbeat.json")), hb);
  assert.deepEqual(hb, {
    at: new Date(T0).toISOString(),
    ok: true,
    overall: "GREEN",
    checkout: "C:/x",
    head: "abc",
  });
});
test("heartbeat: an ops tree that is not clean master is never published; the reason is", async () => {
  const dir = tmp();
  const hb = writeHeartbeat({
    dir,
    jobs,
    now: () => T0,
    platform: "darwin",
    checkout: "C:/x",
    head: "abc",
    check: (tree) => (tree === "C:/x" ? "has uncommitted changes" : null),
  });
  assert.equal(hb.checkout, null);
  assert.equal(hb.checkoutRefused, "C:/x: has uncommitted changes");
  assert.equal(readJ(path.join(dir, "scheduler-heartbeat.json")).checkout, null);
});
test("heartbeat: the default check is ops-run's own treeProblem (one check, both sides)", async () => {
  const dir = tmp();
  const hb = writeHeartbeat({
    dir,
    jobs,
    now: () => T0,
    platform: "darwin",
    checkout: path.join(dir, "no-repo"),
    head: "abc",
  });
  assert.equal(hb.checkout, null);
  assert.match(hb.checkoutRefused, /not a git checkout/);
});
test("status: green, red when late over twice the interval, amber on a failing job", async () => {
  const dir = tmp();
  await runDue({ jobs, dir, now: () => T0, exec: okExec, platform: "darwin" });
  writeHeartbeat({ dir, jobs, now: () => T0, platform: "darwin" });
  assert.equal(status({ jobs, dir, now: () => T0 + 60_000, platform: "darwin" }).light, "GREEN");
  assert.equal(status({ jobs, dir, now: () => T0 + 11 * 60_000, platform: "darwin" }).light, "RED");
  await runDue({
    jobs,
    dir,
    now: () => T0 + 6 * 60_000,
    exec: async () => ({ code: 1, out: "x", timedOut: false }),
    platform: "darwin",
  });
  writeHeartbeat({ dir, jobs, now: () => T0 + 6 * 60_000, platform: "darwin" });
  const s = status({ jobs, dir, now: () => T0 + 7 * 60_000, platform: "darwin" });
  assert.equal(s.light, "AMBER");
  assert.match(s.lines.join("\n"), /FAIL/);
});
test("status: a failed redOnFail job is RED overall", async () => {
  const dir = tmp();
  const rj = [{ ...jobs[0], redOnFail: true }];
  await runDue({
    jobs: rj,
    dir,
    now: () => T0,
    exec: async () => ({ code: 1, out: "dead", timedOut: false }),
    platform: "darwin",
  });
  const hb = writeHeartbeat({ dir, jobs: rj, now: () => T0, platform: "darwin" });
  assert.equal(hb.overall, "RED");
  assert.equal(hb.ok, false);
  assert.match(
    status({ jobs: rj, dir, now: () => T0, platform: "darwin" }).lines.join("\n"),
    /a\s+RED/,
  );
});
// A job may name exit codes that mean "could not check right now" (amberExitCodes): the light is AMBER, never RED,
// even on a redOnFail job. Any other failure, and a timeout, stays RED. master-green's rate floor uses this
// (lead ruling, 2026-12-02): a drained GitHub limit is not a red master, and exit 0 would hide a real red.
test("PLANTED status: a redOnFail job exiting an amberExitCodes code is AMBER, not RED", async () => {
  const dir = tmp();
  const aj = [{ ...jobs[0], redOnFail: true, amberExitCodes: [3] }];
  await runDue({
    jobs: aj,
    dir,
    now: () => T0,
    exec: async () => ({ code: 3, out: "rate floor", timedOut: false }),
    platform: "darwin",
  });
  const hb = writeHeartbeat({ dir, jobs: aj, now: () => T0, platform: "darwin" });
  assert.equal(hb.overall, "AMBER");
  assert.equal(hb.ok, true, "AMBER keeps the heartbeat ok: the scheduler itself is fine");
  const s = status({ jobs: aj, dir, now: () => T0, platform: "darwin" });
  assert.equal(s.light, "AMBER");
  assert.match(s.lines.join("\n"), /a\s+AMBER/);
  assert.equal(
    readJ(path.join(dir, "jobs", "a.json")).ok,
    false,
    "the run record stays honest: not ok",
  );
});
test("status: any other failure of that job, or a timeout on an amber code, is still RED", async () => {
  for (const r of [
    { code: 2, out: "probe failed", timedOut: false },
    { code: 1, out: "master red", timedOut: false },
    { code: 3, out: "killed", timedOut: true },
  ]) {
    const dir = tmp();
    const aj = [{ ...jobs[0], redOnFail: true, amberExitCodes: [3] }];
    await runDue({ jobs: aj, dir, now: () => T0, exec: async () => r, platform: "darwin" });
    assert.equal(
      status({ jobs: aj, dir, now: () => T0, platform: "darwin" }).light,
      "RED",
      JSON.stringify(r),
    );
  }
});
test("seed jobs: master-green's rate-floor exit is an amber code and no other exit of it is (AMBER must not become RED)", async () => {
  const { RATE_EXIT, EXIT } = await import("../ci/master-green.mjs");
  const g = loadJobs().find((j) => j.id === "master-green");
  assert.ok(
    g.amberExitCodes.includes(RATE_EXIT),
    "jobs.json must map the rate-floor exit to AMBER",
  );
  assert.deepEqual(g.amberExitCodes, [RATE_EXIT], "only the rate floor is amber");
  assert.ok(
    ![1, 2, ...Object.values(EXIT)].includes(RATE_EXIT),
    "distinct from red (1), probe failed (2) and ok",
  );
  const dir = tmp();
  await runDue({
    jobs: [g],
    dir,
    now: () => T0,
    exec: async () => ({ code: RATE_EXIT, out: "floor", timedOut: false }),
    platform: "win32",
  });
  writeHeartbeat({ dir, jobs: [g], now: () => T0, platform: "win32" });
  const amber = status({ jobs: [g], dir, now: () => T0, platform: "win32" });
  assert.equal(amber.light, "AMBER");
  assert.match(amber.lines.join("\n"), /master-green\s+AMBER/);
  const red = tmp();
  await runDue({
    jobs: [g],
    dir: red,
    now: () => T0,
    exec: async () => ({ code: 2, out: "probe failed", timedOut: false }),
    platform: "win32",
  });
  assert.match(
    status({ jobs: [g], dir: red, now: () => T0, platform: "win32" }).lines.join("\n"),
    /master-green\s+RED/,
  );
});
test("status: a never-run scheduler is RED; a not-ok heartbeat (launcher: jobs.mjs missing) is RED", () => {
  assert.equal(status({ jobs, dir: tmp(), now: () => T0, platform: "darwin" }).light, "RED");
  const dir = tmp();
  fs.writeFileSync(
    path.join(dir, "scheduler-heartbeat.json"),
    JSON.stringify({
      at: new Date(T0).toISOString(),
      ok: false,
      reason: "jobs.mjs missing at C:/gone",
    }),
  );
  const s = status({ jobs, dir, now: () => T0, platform: "darwin" });
  assert.equal(s.light, "RED");
  assert.match(s.lines[0], /NOT OK \(jobs\.mjs missing at C:\/gone\)/);
});
test("forMachine filters", () => assert.equal(forMachine(jobs, "win32").length, 2));

test("launcher: missing jobs.mjs writes a red heartbeat and exits; present spawns it with a hard timeout", () => {
  const home = tmp();
  assert.equal(launch({ checkout: "C:/gone", home, now: () => T0, exists: () => false }), 1);
  const hb = readJ(path.join(home, ".routeflow", "fleet", "scheduler-heartbeat.json"));
  assert.deepEqual(
    { at: hb.at, failedAt: hb.failedAt, ok: hb.ok, overall: hb.overall, reason: hb.reason },
    {
      at: null, // there never was a good run: no fresh `at` for an age-only reader
      failedAt: new Date(T0).toISOString(),
      ok: false,
      overall: "RED",
      reason: "jobs.mjs missing at C:/gone",
    },
  );
  let call;
  const spawn = (cmd, args, opts) => ((call = { cmd, args, opts }), { status: 0 });
  assert.equal(launch({ checkout: "C:/co", home, exists: () => true, spawn, node: "N" }), 0);
  assert.equal(call.cmd, "N");
  assert.match(call.args[0], /scripts[\\/]fleet[\\/]jobs\.mjs$/);
  assert.equal(call.args[1], "run");
  assert.equal(call.opts.cwd, "C:/co");
  assert.ok(call.opts.timeout > 0 && call.opts.timeout <= 300_000);
});
test("launcher: a failed run keeps the last good `at` and records failedAt; status stays RED and honest", () => {
  const home = tmp();
  const dir = path.join(home, ".routeflow", "fleet");
  const hbFile = path.join(dir, "scheduler-heartbeat.json");
  fs.mkdirSync(dir, { recursive: true });
  const goodAt = new Date(T0).toISOString();
  fs.writeFileSync(hbFile, JSON.stringify({ at: goodAt, ok: true, overall: "GREEN" }));
  const later = T0 + 20 * 60_000;
  const spawn = () => ({ status: 3, signal: null });
  assert.equal(launch({ checkout: "C:/co", home, now: () => later, exists: () => true, spawn }), 1);
  const hb = readJ(hbFile);
  assert.equal(hb.at, goodAt); // NOT refreshed by the failure
  assert.equal(hb.failedAt, new Date(later).toISOString());
  assert.equal(hb.ok, false);
  assert.equal(hb.overall, "RED");
  assert.match(hb.reason, /exit 3/);
  // A second failure still keeps the first good `at`.
  launch({ checkout: "C:/gone", home, now: () => later + 5 * 60_000, exists: () => false });
  assert.equal(readJ(hbFile).at, goodAt);
  const s = status({ jobs, dir, now: () => later, platform: "darwin" });
  assert.equal(s.light, "RED");
  assert.match(s.lines[0], /20 min ago LATE NOT OK/);
  // No good run ever: status says NEVER, not NaN.
  fs.writeFileSync(hbFile, JSON.stringify({ at: null, failedAt: goodAt, ok: false, reason: "x" }));
  assert.match(status({ jobs, dir, now: () => later, platform: "darwin" }).lines[0], /NEVER/);
});
test("launcher writes its heartbeat atomically (temp file + rename, inline: it imports nothing)", () => {
  const src = fs.readFileSync(new URL("./launcher.mjs", import.meta.url), "utf8");
  assert.match(src, /renameSync\(tmp, file\)/);
  assert.match(src, /write = writeAtomic/);
});
test("writeAtomic: writes JSON or text via a same-dir temp file and rename, overwrites, leaves no temp", () => {
  const dir = path.join(tmp(), "deep", "er");
  const f = path.join(dir, "x.json");
  writeAtomic(f, { a: 1 });
  assert.deepEqual(readJ(f), { a: 1 });
  writeAtomic(f, "plain\n");
  assert.equal(fs.readFileSync(f, "utf8"), "plain\n");
  assert.deepEqual(fs.readdirSync(dir), ["x.json"]);
  // A target that cannot be replaced (a directory) throws and still leaves no temp file behind.
  fs.mkdirSync(path.join(dir, "d.json"));
  assert.throws(() => writeAtomic(path.join(dir, "d.json"), { b: 2 }));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["d.json", "x.json"]);
});
test("every heartbeat / status / Ops JSON write in the fleet scripts goes through writeAtomic", () => {
  for (const f of ["jobs.mjs", "merge-desk.mjs", "probe.mjs"]) {
    const src = fs.readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /writeFileSync/, `${f} writes a file directly`);
    assert.match(src, /writeAtomic\(/, f);
  }
});
test("seed jobs: runner-refresh is first, runs first, is redOnFail on every machine", () => {
  const all = loadJobs();
  const r = all[0];
  assert.equal(r.id, "runner-refresh");
  assert.equal(r.first, true);
  assert.equal(r.redOnFail, true);
  assert.equal(r.machine, "any");
  assert.deepEqual(r.command.slice(1), [
    "scripts/fleet/probe.mjs",
    "refresh",
    "--max-behind",
    "20",
  ]);
});
test("runDue: a `first` job finishes before any other job starts", async () => {
  const dir = tmp();
  const order = [];
  const exec = async (job) => {
    order.push(`start ${job.id}`);
    await new Promise((r) => setTimeout(r, job.id === "r" ? 30 : 1));
    order.push(`end ${job.id}`);
    return { code: 0, out: "", timedOut: false };
  };
  const js = [
    { id: "a", command: ["x"], everyMinutes: 5, timeoutSec: 60, machine: "any" },
    { id: "r", command: ["x"], everyMinutes: 5, timeoutSec: 60, machine: "any", first: true },
    { id: "b", command: ["x"], everyMinutes: 5, timeoutSec: 60, machine: "any" },
  ];
  await runDue({ jobs: js, dir, now: () => T0, exec, platform: "darwin" });
  assert.deepEqual(order.slice(0, 2), ["start r", "end r"]);
  assert.equal(order.length, 6);
});
/** Fake git for refreshProbe: branch, behind count, failure switches; records calls. */
function fakeGit({ branch = "fleet/runner", behind = 0, fetchFails, ffFails } = {}) {
  const calls = [];
  const fn = (args) => {
    const a = args.slice(2).join(" ");
    calls.push(a);
    if (a === "fetch origin" && fetchFails)
      throw Object.assign(new Error("x"), { stderr: "no net" });
    if (a.startsWith("merge") && ffFails)
      throw Object.assign(new Error("x"), { stderr: "fatal: Not possible to fast-forward" });
    if (a.includes("--abbrev-ref")) return `${branch}\n`;
    if (a.startsWith("rev-list")) return `${behind}\n`;
    if (a === "rev-parse HEAD") return "c".repeat(40) + "\n";
    return "";
  };
  fn.calls = calls;
  return fn;
}
const NEVER = /^(checkout|reset|switch|stash|restore)\b/;
test("runner-refresh: on fleet/runner it fetches then fast-forwards only; never checkout/reset/switch", () => {
  const git = fakeGit();
  const r = refreshProbe({ cwd: "C:/co", git });
  assert.equal(r.ok, true, r.line);
  assert.deepEqual(git.calls.slice(0, 3), [
    "fetch origin",
    "rev-parse --abbrev-ref HEAD",
    "merge --ff-only origin/master",
  ]);
  assert.ok(!git.calls.some((c) => NEVER.test(c)), git.calls);
  assert.match(r.line, /fleet\/runner @ cccccccccc, 0 behind/);
});
test("runner-refresh: RED when the fast-forward fails or the fetch fails", () => {
  const ff = refreshProbe({ git: fakeGit({ ffFails: true }) });
  assert.equal(ff.ok, false);
  assert.match(ff.line, /fast-forward to origin\/master failed: fatal: Not possible/);
  const nf = refreshProbe({ git: fakeGit({ fetchFails: true }) });
  assert.equal(nf.ok, false);
  assert.match(nf.line, /fetch origin failed/);
});
/** A git whose merge fails on index.lock until `unlocked`; `lock` is the injected lock state. */
function lockedGit() {
  const g = fakeGit();
  let blocked = true;
  const fn = (args) => {
    if (args.slice(2).join(" ").startsWith("merge") && blocked) {
      g.calls.push("merge-blocked");
      throw Object.assign(new Error("x"), {
        stderr: "fatal: Unable to create '/co/.git/index.lock': File exists.",
      });
    }
    return g(args);
  };
  fn.calls = g.calls;
  fn.unlock = () => (blocked = false);
  return fn;
}
test("runner-refresh: an index.lock older than 30 min with no git running is removed and the merge retried once", () => {
  const git = lockedGit();
  const removed = [];
  const r = refreshProbe({
    cwd: "C:/co",
    git,
    lock: {
      info: () => ({ path: "C:/co/.git/index.lock", ageMin: 37 * 60 }),
      gitRunning: () => false,
      remove: (p) => (removed.push(p), git.unlock()),
    },
  });
  assert.equal(r.ok, true, r.line);
  assert.deepEqual(removed, ["C:/co/.git/index.lock"]);
});
test("runner-refresh: a young lock, or a running git, keeps the lock and the probe RED", () => {
  for (const lock of [
    { info: () => ({ path: "p", ageMin: 5 }), gitRunning: () => false },
    { info: () => ({ path: "p", ageMin: 90 }), gitRunning: () => true },
  ]) {
    const removed = [];
    const r = refreshProbe({ git: lockedGit(), lock: { ...lock, remove: (p) => removed.push(p) } });
    assert.equal(r.ok, false);
    assert.match(r.line, /index\.lock/);
    assert.deepEqual(removed, []);
  }
});
test("runner-refresh: detached is never merged; RED only when more than 20 behind", () => {
  const near = fakeGit({ branch: "HEAD", behind: 20 });
  assert.equal(refreshProbe({ git: near }).ok, true);
  assert.ok(!near.calls.some((c) => c.startsWith("merge")));
  const far = refreshProbe({ git: fakeGit({ branch: "HEAD", behind: 21 }) });
  assert.equal(far.ok, false);
  assert.match(far.line, /21 behind origin\/master \(max 20\)/);
  assert.equal(refreshProbe({ git: fakeGit({ behind: 21 }) }).ok, false);
});
test("runner-refresh: any other branch (e.g. master) is RED and untouched", () => {
  const git = fakeGit({ branch: "master" });
  const r = refreshProbe({ git });
  assert.equal(r.ok, false);
  assert.match(r.line, /on master, not fleet\/runner/);
  assert.ok(!git.calls.some((c) => c.startsWith("merge") || NEVER.test(c)));
});
test("launcher is self-contained (imports only node: modules)", () => {
  const src = fs.readFileSync(new URL("./launcher.mjs", import.meta.url), "utf8");
  for (const m of src.matchAll(/^import .* from "([^"]+)";$/gm)) assert.match(m[1], /^node:/);
});

test("watchdog probe: alive only when the pid really is the watchdog; unknown visibility is RED", () => {
  const lock = JSON.stringify({ pid: 1, deadline: "2026-12-01T03:00:00Z" });
  const gh = () => JSON.stringify({ visibility: "PUBLIC" });
  const base = { lock: "l", now: () => T0, readFile: () => lock, gh };
  assert.equal(watchdogProbe({ ...base, who: () => "watchdog" }).ok, true);
  const other = watchdogProbe({ ...base, who: () => "other" });
  assert.equal(other.ok, false);
  assert.match(other.line, /is OTHER/);
  assert.equal(watchdogProbe({ ...base, who: () => "gone" }).ok, false);
  const late = { ...base, now: () => Date.parse("2026-12-01T05:00:00Z"), who: () => "gone" };
  assert.equal(watchdogProbe(late).ok, false);
  const off = watchdogProbe({
    ...base,
    who: () => "watchdog",
    gh: () => {
      throw new Error("offline");
    },
  });
  assert.equal(off.ok, false);
  assert.match(off.line, /visibility unknown/);
});
test("identify: reads the command line (Windows CIM / macOS ps)", () => {
  const win = (cmd) => () => ({ status: 0, stdout: cmd });
  assert.equal(
    identify(1, { platform: "win32", spawn: win("node scripts/visibility-watchdog.mjs") }),
    "watchdog",
  );
  assert.equal(identify(1, { platform: "win32", spawn: win("node other.js") }), "other");
  assert.equal(identify(1, { platform: "win32", spawn: win(""), alive: () => false }), "gone");
  assert.equal(
    identify(1, { platform: "darwin", spawn: () => ({ status: 1, stdout: "" }) }),
    "gone",
  );
});
// 12-02: from the hidden scheduler the CIM query failed or came back empty, so a live watchdog read
// UNKNOWN (RED for hours). The fallback settles it by the pid itself (process.kill(pid, 0)) and the
// process's start time against the lock's startedAt: a pid is reused by another process soon after
// the watchdog dies (77 node processes on the PC), so a live pid alone proves nothing (R-768).
test("identify: a failed or empty CIM answer is settled by the pid's start time, never unknown", () => {
  const startedAt = "2026-12-02T00:31:26.259Z";
  const fake = ({ cim, start }) => {
    const calls = [];
    const spawn = (cmd, args) => {
      const script = String(args.at(-1));
      calls.push(/StartTime/.test(script) ? "start" : "cim");
      return /StartTime/.test(script) ? start : cim;
    };
    return { spawn, calls };
  };
  const failed = { status: 1, stdout: "", stderr: "Access denied" };
  const timedOut = { status: null, error: new Error("ETIMEDOUT"), stdout: "" };
  const empty = { status: 0, stdout: "\r\n" };
  const at = (iso) => ({ status: 0, stdout: `${iso}\r\n` });
  const win = (cim, start, alive, lockStart = startedAt) =>
    identify(27320, { platform: "win32", ...fake({ cim, start }), alive, startedAt: lockStart });
  for (const cim of [failed, timedOut, empty]) {
    const same = at("2026-12-02T00:31:26.1500000Z");
    assert.equal(
      win(cim, same, () => true),
      "watchdog",
      "alive, started with the lock",
    );
    const reused = at("2026-12-02T01:31:26.1500000Z");
    assert.equal(
      win(cim, reused, () => true),
      "other",
      "alive, started 1 h later: a reused pid",
    );
    assert.equal(
      win(cim, failed, () => true),
      "unverified",
      "start time unreadable: not green",
    );
    assert.equal(
      win(cim, at("garbage"), () => true),
      "unverified",
    );
    assert.equal(
      win(cim, same, () => true, null),
      "unverified",
      "a lock with no startedAt",
    );
    assert.equal(
      win(cim, same, () => false),
      "gone",
      "the pid itself is the last word on dead",
    );
  }
  const { spawn, calls } = fake({ cim: failed, start: at(startedAt) });
  identify(27320, { platform: "win32", spawn, alive: () => false, startedAt });
  assert.deepEqual(calls, ["cim"], "a dead pid needs no start-time query");
});
test("watchdog probe: passes the lock's startedAt; UNVERIFIED and OTHER are RED, never green", () => {
  const lock = JSON.stringify({ pid: 27320, deadline: "2026-12-01T03:00:00Z", startedAt: "S" });
  const gh = () => JSON.stringify({ visibility: "PUBLIC" });
  const seen = [];
  const probe = (id) =>
    watchdogProbe({
      lock: "l",
      now: () => T0,
      readFile: () => lock,
      gh,
      who: (pid, o) => (seen.push([pid, o?.startedAt]), id),
    });
  const u = probe("unverified");
  assert.equal(u.ok, false);
  assert.match(u.line, /watchdog pid 27320 is UNVERIFIED/);
  assert.match(u.line, /start time/);
  assert.equal(probe("other").ok, false);
  assert.equal(probe("watchdog").ok, true);
  assert.deepEqual(seen[0], [27320, "S"]);
});
test("disk probe writes disk-<machine>.json {machine, freeGb, at}", () => {
  const dir = tmp();
  const statfs = () => ({ bavail: 10n, bsize: 1024n ** 3n });
  assert.equal(
    diskProbe({ p: ".", minGb: 15, statfs, dir, machine: "laptop", now: () => T0 }).ok,
    false,
  );
  assert.deepEqual(readJ(path.join(dir, "disk-laptop.json")), {
    machine: "laptop",
    freeGb: 10,
    at: new Date(T0).toISOString(),
  });
  assert.equal(machineName({ machine: { default: "pc", hosts: { MBP: "mac" } } }, "MBP"), "mac");
  assert.equal(machineName({ machine: { default: "pc", hosts: {} } }, "X"), "pc");
});
test("queue probe: age from the zero-padded ms ticket NAME, not the file mtime", () => {
  const name = (ms) => `${String(ms).padStart(15, "0")}-123-abcd.json`;
  assert.equal(ticketMs(name(T0)), T0);
  const old = queueProbe({
    dir: "q",
    maxMin: 30,
    now: () => T0,
    list: () => [name(T0 - 45 * 60_000), name(T0)],
  });
  assert.equal(old.ok, false);
  assert.match(old.line, /45 min of 2 queued/);
  assert.equal(
    queueProbe({ dir: "q", maxMin: 30, now: () => T0, list: () => [name(T0 - 60_000)] }).ok,
    true,
  );
  const none = () => {
    throw new Error("none");
  };
  assert.equal(queueProbe({ dir: "q", maxMin: 30, now: () => T0, list: none }).ok, true);
});
test("ops probe", async () => {
  const answer = (j) => async () => ({ json: async () => j });
  const at = (ms) => new Date(T0 - ms).toISOString();
  const now = () => T0;
  const fresh = { ok: true, generatedAt: at(30_000), sources: { github: true, specs: true } };
  assert.equal((await opsProbe({ url: "u", now, fetchFn: answer(fresh) })).ok, true);
  const down = async () => {
    throw new Error("refused");
  };
  assert.equal((await opsProbe({ url: "u", now, fetchFn: down })).ok, false);
  // up is not enough: /api/health always says ok:true, so age and sources decide
  const old = await opsProbe({
    url: "u",
    now,
    fetchFn: answer({ ...fresh, generatedAt: at(600_000) }),
  });
  assert.equal(old.ok, false);
  assert.match(old.line, /snapshot 10 min old/);
  const none = await opsProbe({ url: "u", now, fetchFn: answer({ ok: true }) });
  assert.equal(none.ok, false);
  const src = await opsProbe({
    url: "u",
    now,
    fetchFn: answer({ ...fresh, sources: { github: true, specs: false } }),
  });
  assert.equal(src.ok, false);
  assert.match(src.line, /specs/);
  assert.equal(
    (
      await opsProbe({
        url: "u",
        now,
        maxAgeSec: 900,
        fetchFn: answer({ ...fresh, generatedAt: at(600_000) }),
      })
    ).ok,
    true,
  );
});
test("execJob runs a real command with the scheduler's own node and kills one past its timeout", async () => {
  const ok = await execJob({ command: ["node", "-e", "console.log('hi')"], timeoutSec: 20 });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /hi/);
  const slow = await execJob({
    command: ["node", "-e", "setTimeout(() => {}, 20000)"],
    timeoutSec: 1,
  });
  assert.equal(slow.timedOut, true);
  const missing = await execJob({ command: ["no-such-binary-xyz"], timeoutSec: 5 });
  assert.notEqual(missing.code, 0);
});
test("run mode has a whole-run hard stop", () => {
  const src = fs.readFileSync(new URL("./jobs.mjs", import.meta.url), "utf8");
  assert.match(src, /setTimeout\(\(\) => process\.exit\(3\), RUN_HARD_STOP_MS\)\.unref\(\)/);
  assert.match(src, /RUN_HARD_STOP_MS = 270_000/);
});

// A5 (infra review 2026-12-01): a red master or a new critical advisory turned every open PR red before anyone
// saw it (the advisory alone: 22 red chain lanes in 12 h). Both are checked on master on a schedule and page as RED.
test("seed jobs: master-green and master-advisories run on a schedule and are redOnFail", () => {
  const all = loadJobs();
  const g = all.find((j) => j.id === "master-green");
  const a = all.find((j) => j.id === "master-advisories");
  assert.ok(g && a, "both jobs are seeded");
  assert.deepEqual(g.command, ["node", "scripts/ci/master-green.mjs"]);
  assert.deepEqual(a.command, ["node", "scripts/ci-audit-critical.mjs"]);
  assert.equal(g.redOnFail, true);
  assert.equal(a.redOnFail, true);
  assert.ok(g.everyMinutes <= 5, "master-green every 5 min or more often");
  assert.ok(a.everyMinutes <= 30, "advisories at least every 30 min");
  for (const j of [g, a])
    assert.ok(j.timeoutSec * 1000 < 270_000, `${j.id} fits the run's hard stop`);
  for (const f of [g.command[1], a.command[1]])
    assert.ok(fs.existsSync(new URL(`../../${f}`, import.meta.url)), `${f} exists`);
});

test("seed jobs: ops-health turns RED on ops-run's alert (a stale heartbeat or a refused ops tree)", () => {
  const job = loadJobs().find((j) => j.id === "ops-health");
  const i = job.command.indexOf("--alerts");
  assert.ok(i > 0, "ops-health has --alerts");
  assert.ok(
    job.command[i + 1].split(",").some((f) => f.endsWith("/.routeflow/fleet/ops-run-alert.txt")),
    job.command[i + 1],
  );
});

test("pause: jobs/<id>.paused skips the job, logs it with the reason, and writes no run record", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "jobs", "a.paused"), "owner: disk work\nsecond line ignored\n");
  const seen = [];
  const logs = [];
  const exec = async (j) => (seen.push(j.id), { code: 0, out: "fine", timedOut: false });
  const ran = await runDue({
    jobs,
    dir,
    now: () => T0,
    exec,
    platform: "win32",
    log: (l) => logs.push(l),
  });
  assert.deepEqual(ran, ["w"]);
  assert.deepEqual(seen, ["w"]);
  assert.match(logs.join("\n"), /^paused: a \(owner: disk work\)/m);
  assert.equal(fs.existsSync(path.join(dir, "jobs", "a.json")), false);
  assert.equal(fs.existsSync(path.join(dir, "jobs", "a.running")), false);
});

test("pause: status shows PAUSED (never LATE or RED), the heartbeat lists it, overall AMBER", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  const old = new Date(T0 - 300 * 60_000).toISOString();
  // a's last run is long past twice its interval and failed: paused, that is not a page
  writeAtomic(path.join(dir, "jobs", "a.json"), { id: "a", finishedAt: old, ok: false, tail: "x" });
  writeAtomic(path.join(dir, "jobs", "w.json"), {
    id: "w",
    finishedAt: new Date(T0).toISOString(),
    ok: true,
    tail: "fine",
  });
  fs.writeFileSync(path.join(dir, "jobs", "a.paused"), "");
  const hb = writeHeartbeat({
    dir,
    jobs: [{ ...jobs[0], redOnFail: true }, jobs[1]],
    now: () => T0,
    platform: "win32",
    checkout: "/c",
    head: "h",
  });
  assert.equal(hb.overall, "AMBER");
  assert.equal(hb.ok, true);
  assert.equal(hb.paused.length, 1);
  assert.equal(hb.paused[0].id, "a");
  assert.equal(hb.paused[0].reason, null);
  assert.ok(Number.isFinite(Date.parse(hb.paused[0].since)));
  const s = status({ jobs, dir, now: () => T0, platform: "win32" });
  const line = s.lines.find((l) => l.startsWith("a "));
  assert.match(line, /PAUSED/);
  assert.doesNotMatch(line, /LATE|RED/);
  assert.match(line, /a\.paused/, "says which file to remove to resume");
  assert.equal(s.light, "AMBER");
});

test("pause: removing the flag resumes the job on the next run", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  const flag = path.join(dir, "jobs", "a.paused");
  fs.writeFileSync(flag, "x");
  const quiet = () => {};
  assert.deepEqual(
    await runDue({ jobs, dir, now: () => T0, exec: okExec, platform: "darwin", log: quiet }),
    [],
  );
  fs.rmSync(flag);
  assert.deepEqual(
    await runDue({ jobs, dir, now: () => T0, exec: okExec, platform: "darwin", log: quiet }),
    ["a"],
  );
});

test("ops probe: a dated note from the last 24 h is quoted without turning it red; an old one is not", async () => {
  const fresh = { ok: true, generatedAt: new Date(T0 - 30_000).toISOString(), sources: {} };
  const fetchFn = async () => ({ json: async () => fresh });
  const now = () => T0;
  const files = {
    "/o/store-lock.txt": `${new Date(T0 - 3_600_000).toISOString()} cleared a stale store index.lock (20 min old)\n`,
    "/o/old.txt": `${new Date(T0 - 2 * 86_400_000).toISOString()} cleared a stale store index.lock\n`,
  };
  const read = (f) => {
    if (!(f in files)) throw new Error("ENOENT");
    return files[f];
  };
  const r = await opsProbe({ url: "u", now, fetchFn, read, notes: ["/o/store-lock.txt", "/nope"] });
  assert.equal(r.ok, true);
  assert.match(r.line, /NOTE store-lock\.txt: .*cleared a stale store index\.lock \(20 min old\)/);
  const o = await opsProbe({ url: "u", now, fetchFn, read, notes: ["/o/old.txt"] });
  assert.doesNotMatch(o.line, /NOTE/);
});

// R-2046 MF1: "is a git running" is decided by start time vs the lock's mtime, never by a command line naming the tree.
import { gitStartedBefore, LOCK_SLACK_MS } from "./git-held.mjs";
const LOCK_AT = Date.parse("2026-12-04T00:00:00Z");
const CUT = LOCK_AT + LOCK_SLACK_MS;
test("git-held (win): a git started before the lock may hold it, one started after cannot; unreadable counts as running", () => {
  assert.equal(gitStartedBefore("2026-12-03T23:00:00.0000000Z\n", true, CUT), true);
  assert.equal(
    gitStartedBefore("2026-12-04T09:00:00.1234567Z\n2026-12-04T10:00:00.0000000Z\n", true, CUT),
    false,
  );
  assert.equal(gitStartedBefore("", true, CUT), false);
  assert.equal(gitStartedBefore("not a time\n", true, CUT), true);
});
test("git-held (ps): only git processes count, by lstart; a git line it cannot parse counts as running", () => {
  const ps = (rows) => rows.join("\n") + "\n";
  assert.equal(
    gitStartedBefore(
      ps(["Thu Dec  3 23:00:00 2026 /usr/bin/git merge --ff-only origin/master"]),
      false,
      Date.parse("Fri Dec  4 12:00:00 2026"),
    ),
    true,
  );
  assert.equal(
    gitStartedBefore(
      ps(["Thu Dec  3 23:00:00 2026 node server.mjs", "Sat Dec  5 01:00:00 2026 git status"]),
      false,
      Date.parse("Fri Dec  4 12:00:00 2026"),
    ),
    false,
  );
  assert.equal(gitStartedBefore("garbled git status\n", false, CUT), true);
});
test("runner-refresh: a git started before the lock blocks removal even when its command line names no tree (red a)", () => {
  const removed = [];
  const r = refreshProbe({
    git: lockedGit(),
    lock: {
      info: () => ({ path: "p", mtimeMs: LOCK_AT, ageMin: 90 }),
      gitRunning: (_cwd, mtime) =>
        gitStartedBefore("2026-12-03T23:00:00.0000000Z\n", true, mtime + LOCK_SLACK_MS),
      remove: (p) => removed.push(p),
    },
  });
  assert.equal(r.ok, false);
  assert.deepEqual(removed, []);
});
test("runner-refresh: every git started after the lock lets it go, and the merge is retried (red b)", () => {
  const git = lockedGit();
  const r = refreshProbe({
    git,
    lock: {
      info: () => ({ path: "p", mtimeMs: LOCK_AT, ageMin: 90 }),
      gitRunning: (_cwd, mtime) =>
        gitStartedBefore("2026-12-04T10:00:00.0000000Z\n", true, mtime + LOCK_SLACK_MS),
      remove: () => git.unlock(),
    },
  });
  assert.equal(r.ok, true, r.line);
});
test("runner-refresh: a remove that throws is a RED line, not a throw (red c)", () => {
  const r = refreshProbe({
    git: lockedGit(),
    lock: {
      info: () => ({ path: "p", mtimeMs: LOCK_AT, ageMin: 90 }),
      gitRunning: () => false,
      remove: () => {
        throw new Error("EBUSY: resource busy or locked");
      },
    },
  });
  assert.equal(r.ok, false);
  assert.match(r.line, /could not remove a stale index\.lock: EBUSY/);
});

test("seed jobs: the ops clone is repacked daily on every machine, within the run's hard stop", () => {
  const job = loadJobs().find((j) => j.id === "ops-repack");
  assert.ok(job, "ops-repack is seeded");
  assert.deepEqual(job.command, ["node", "tools/ops-monitor/bin/ops-repack.mjs"]);
  assert.equal(job.everyMinutes, 1440);
  assert.equal(job.machine, "any");
  assert.ok(job.timeoutSec * 1000 < 270_000);
});
