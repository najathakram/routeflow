import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { forMachine, loadJobs, runDue, status } from "./jobs.mjs";
import { diskProbe, opsProbe, queueProbe, watchdogProbe } from "./probe.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "jobs-"));
const T0 = Date.parse("2026-11-30T00:00:00Z");
const jobs = [
  { id: "a", command: ["x"], everyMinutes: 5, timeoutSec: 60, machine: "any" },
  { id: "w", command: ["x"], everyMinutes: 5, timeoutSec: 60, machine: "win32" },
];
const okExec = async () => ({ code: 0, out: "fine", timedOut: false });

test("seed jobs file loads and every job has the fields", () => {
  for (const j of loadJobs()) {
    assert.ok(
      j.id && Array.isArray(j.command) && j.everyMinutes > 0 && j.timeoutSec > 0 && j.machine,
    );
  }
});
test("due job runs, not-due job waits, other-machine job is skipped", async () => {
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
  assert.ok(fs.existsSync(path.join(dir, "heartbeat.json")));
});
test("a job never overlaps itself; a failing job is recorded", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "jobs", "a.running"), JSON.stringify({ at: T0 }));
  let n = 0;
  const exec = async () => (n++, { code: 1, out: "boom", timedOut: false });
  await runDue({ jobs, dir, now: () => T0 + 1000, exec, platform: "darwin" });
  assert.equal(n, 0);
  await runDue({ jobs, dir, now: () => T0 + 10 * 60_000, exec, platform: "darwin" }); // stale marker
  assert.equal(n, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "jobs", "a.json"), "utf8")).ok, false);
});
test("a hanging job is recorded as timed out", async () => {
  const dir = tmp();
  const exec = async () => ({ code: 1, out: "", timedOut: true });
  await runDue({ jobs, dir, now: () => T0, exec, platform: "darwin" });
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, "jobs", "a.json"), "utf8")).timedOut,
    true,
  );
});
test("status: green, red when late over twice the interval, amber on a failing job", async () => {
  const dir = tmp();
  await runDue({ jobs, dir, now: () => T0, exec: okExec, platform: "darwin" });
  assert.equal(status({ jobs, dir, now: () => T0 + 60_000, platform: "darwin" }).light, "GREEN");
  assert.equal(status({ jobs, dir, now: () => T0 + 11 * 60_000, platform: "darwin" }).light, "RED");
  const bad = async () => ({ code: 1, out: "x", timedOut: false });
  await runDue({ jobs, dir, now: () => T0 + 6 * 60_000, exec: bad, platform: "darwin" });
  const s = status({ jobs, dir, now: () => T0 + 7 * 60_000, platform: "darwin" });
  assert.equal(s.light, "AMBER");
  assert.match(s.lines.join("\n"), /FAIL/);
});
test("forMachine filters", () => assert.equal(forMachine(jobs, "win32").length, 2));

test("probes: watchdog, disk, queue, ops", async () => {
  const lock = JSON.stringify({ pid: 1, deadline: "2026-12-01T03:00:00Z" });
  const gh = () => JSON.stringify({ visibility: "PUBLIC" });
  const base = { lock: "l", now: () => T0, readFile: () => lock, gh };
  assert.equal(watchdogProbe({ ...base, alive: () => true }).ok, true);
  assert.equal(watchdogProbe({ ...base, alive: () => false }).ok, false);
  const late = { ...base, now: () => Date.parse("2026-12-01T05:00:00Z"), alive: () => false };
  assert.equal(watchdogProbe(late).ok, false);
  const statfs = () => ({ bavail: 10n, bsize: 1024n ** 3n });
  assert.equal(diskProbe({ p: ".", minGb: 15, statfs }).ok, false);
  assert.equal(
    queueProbe({ dir: "q", maxMin: 30, now: () => T0, list: () => [T0 - 45 * 60_000] }).ok,
    false,
  );
  const none = () => {
    throw new Error("none");
  };
  assert.equal(queueProbe({ dir: "q", maxMin: 30, now: () => T0, list: none }).ok, true);
  const up = async () => ({ json: async () => ({ ok: true }) });
  assert.equal((await opsProbe({ url: "u", fetchFn: up })).ok, true);
  const down = async () => {
    throw new Error("refused");
  };
  assert.equal((await opsProbe({ url: "u", fetchFn: down })).ok, false);
});

test("execJob runs a real command with the scheduler's own node and kills one past its timeout", async () => {
  const { execJob } = await import("./jobs.mjs");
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
test("status: a never-run scheduler is RED", () => {
  assert.equal(status({ jobs, dir: tmp(), now: () => T0, platform: "darwin" }).light, "RED");
});
