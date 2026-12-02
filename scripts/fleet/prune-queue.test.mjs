// The desk's prune queue (hygiene program B2): the desk appends one line per confirmed squash, a 15-minute
// job hands the queue to `janitor --from-queue`, report-only for the first 24 h, then --apply.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendPruneEntry,
  machineName,
  pruneArgs,
  pruneMode,
  QUEUE_FILE,
  START_FILE,
} from "./prune-queue.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "prune-queue-"));
const H = 60 * 60_000;
const T0 = Date.parse("2026-12-02T12:00:00Z");
const entry = (o = {}) => ({
  machine: "pc",
  pr: 4001,
  headRef: "feat/x",
  headSha: "a".repeat(40),
  mergeCommit: "c".repeat(40),
  ...o,
});

test("an appended entry is one JSON line carrying machine, pr, headRef, headSha and mergeCommit", () => {
  const dir = tmp();
  appendPruneEntry({ dir, entry: entry(), now: () => new Date(T0) });
  appendPruneEntry({ dir, entry: entry({ pr: 4002 }), now: () => new Date(T0 + H) });
  const lines = fs.readFileSync(path.join(dir, QUEUE_FILE), "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assert.deepEqual(
    [first.machine, first.pr, first.headRef, first.headSha, first.mergeCommit],
    ["pc", 4001, "feat/x", "a".repeat(40), "c".repeat(40)],
  );
  assert.equal(first.at, "2026-12-02T12:00:00.000Z");
});

test("the 24 h report-only clock starts at the FIRST entry and never moves", () => {
  const dir = tmp();
  appendPruneEntry({ dir, entry: entry(), now: () => new Date(T0) });
  appendPruneEntry({ dir, entry: entry({ pr: 4002 }), now: () => new Date(T0 + 30 * H) });
  assert.equal(
    fs.readFileSync(path.join(dir, START_FILE), "utf8").trim(),
    new Date(T0).toISOString(),
  );
});

test("an entry with a missing or malformed field is refused at write, nothing queued", () => {
  const dir = tmp();
  for (const bad of [
    entry({ headSha: "abc" }),
    entry({ headRef: "" }),
    entry({ pr: 0 }),
    entry({ machine: "" }),
    entry({ mergeCommit: null }),
  ]) {
    assert.throws(
      () => appendPruneEntry({ dir, entry: bad, now: () => new Date(T0) }),
      /prune queue/,
    );
  }
  assert.equal(fs.existsSync(path.join(dir, QUEUE_FILE)), false);
  assert.equal(fs.existsSync(path.join(dir, START_FILE)), false, "no entry, no clock");
});

test("report-only until 24 h after the first entry; no queue yet is report-only too", () => {
  const dir = tmp();
  assert.deepEqual(pruneMode({ dir, now: () => T0 }), {
    apply: false,
    why: "no queue entry yet: the 24 h report-only clock has not started",
  });
  appendPruneEntry({ dir, entry: entry(), now: () => new Date(T0) });
  const at = (ms) => pruneMode({ dir, now: () => T0 + ms });
  assert.equal(at(0).apply, false);
  assert.equal(at(23 * H + 59 * 60_000).apply, false);
  assert.match(at(23 * H).why, /report-only/);
  assert.equal(at(24 * H).apply, true);
  assert.equal(at(90 * H).apply, true);
});

test("an unreadable or future clock file never turns apply on", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, START_FILE), "not a date");
  assert.equal(pruneMode({ dir, now: () => T0 }).apply, false);
  fs.writeFileSync(path.join(dir, START_FILE), new Date(T0 + 5 * H).toISOString());
  assert.equal(pruneMode({ dir, now: () => T0 }).apply, false, "a start in the future");
});

test("the janitor argv is --from-queue <file>, plus --apply only in apply mode, never --paths", () => {
  const dir = tmp();
  const report = pruneArgs({ dir, apply: false });
  assert.deepEqual(report.slice(-2), ["--from-queue", path.join(dir, QUEUE_FILE)]);
  assert.ok(!report.includes("--apply"));
  const apply = pruneArgs({ dir, apply: true });
  assert.ok(apply.includes("--apply"));
  for (const a of [report, apply]) {
    assert.ok(!a.includes("--paths") && !a.includes("--target") && !a.includes("--stale-branches"));
    assert.match(a[0], /janitor\.mjs$/);
  }
});

test("machineName reads seats.json, then RF_MACHINE, never guesses a laptop as the pc", () => {
  const home = tmp();
  assert.equal(machineName({ home, env: {} }), "unknown");
  fs.writeFileSync(path.join(home, "seats.json"), JSON.stringify({ machine: "pc" }));
  assert.equal(machineName({ home, env: {} }), "pc");
  assert.equal(machineName({ home, env: { RF_MACHINE: "laptop" } }), "laptop");
});

test("jobs.json registers tree-prune on the PC, 15 minutes, and the command has no apply of its own", () => {
  const jobs = JSON.parse(fs.readFileSync(new URL("./jobs.json", import.meta.url), "utf8")).jobs;
  const j = jobs.find((x) => x.id === "tree-prune");
  assert.ok(j, "tree-prune job missing");
  assert.equal(j.everyMinutes, 15);
  assert.equal(j.machine, "win32");
  assert.ok(
    !j.command.includes("--apply"),
    "the 24 h switch lives in prune-queue.mjs, not the job",
  );
  assert.match(j.command.join(" "), /prune-queue\.mjs run/);
});
