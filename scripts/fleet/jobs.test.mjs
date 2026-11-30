import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execJob, forMachine, loadJobs, runDue, status, writeHeartbeat } from "./jobs.mjs";
import { launch } from "./launcher.mjs";
import {
  diskProbe,
  identify,
  machineName,
  opsProbe,
  queueProbe,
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
    { at: hb.at, ok: hb.ok, reason: hb.reason },
    { at: new Date(T0).toISOString(), ok: false, reason: "jobs.mjs missing at C:/gone" },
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
  assert.equal(identify(1, { platform: "win32", spawn: win("") }), "gone");
  assert.equal(
    identify(1, { platform: "darwin", spawn: () => ({ status: 1, stdout: "" }) }),
    "gone",
  );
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
  assert.equal(
    (await opsProbe({ url: "u", fetchFn: async () => ({ json: async () => ({ ok: true }) }) })).ok,
    true,
  );
  const down = async () => {
    throw new Error("refused");
  };
  assert.equal((await opsProbe({ url: "u", fetchFn: down })).ok, false);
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
