// L5b: the freshness panel. One row per routine with its age and a limit; a row with no source is
// "not measured", never a stale green. buildFreshness is pure; readFreshnessInputs reads the
// machine-local folders (heavy-slot queue, ~/.routeflow/fleet) and the repo / specs files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FRESHNESS_ROWS,
  buildFreshness,
  freshnessAlarms,
  readFleetFile,
  readFreshnessInputs,
  stampOf,
} from "../lib/freshness.mjs";

const NOW = Date.parse("2026-11-30T00:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms) => new Date(NOW - ms).toISOString();
const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));

test("every fixed row is present, and with no inputs every one is not measured", () => {
  const rows = byId(buildFreshness({ now: NOW, inputs: {} }));
  for (const def of FRESHNESS_ROWS) {
    assert.ok(rows[def.id], `missing row ${def.id}`);
    assert.equal(rows[def.id].state, "not-measured", def.id);
    assert.equal(rows[def.id].ageMs, null, def.id);
    assert.equal(rows[def.id].value, "not measured", def.id);
    assert.equal(typeof rows[def.id].limitMs, "number", def.id);
  }
  // The disk row for this machine is listed even before a reading exists.
  assert.ok(rows["disk"], "the local disk row is always listed");
  assert.equal(rows["disk"].state, "not-measured");
});

test("a fresh stamp is ok, one past its limit is stale (never ok)", () => {
  const inputs = {
    fleet: {
      "scheduler-heartbeat": { at: ago(2 * MIN) },
      "merge-desk": { at: ago(3 * HOUR) },
    },
  };
  const rows = byId(buildFreshness({ now: NOW, inputs }));
  assert.equal(rows["scheduler-heartbeat"].state, "ok");
  assert.equal(rows["scheduler-heartbeat"].ageMs, 2 * MIN);
  assert.equal(rows["merge-desk"].state, "stale");
  assert.equal(rows["merge-desk"].ageMs, 3 * HOUR);
});

test("a stamp that is unreadable or in the future is not measured, with the reason", () => {
  const inputs = {
    fleet: {
      "scheduler-heartbeat": { at: "yesterday-ish" },
      "merge-desk": { at: new Date(NOW + 10 * MIN).toISOString() },
    },
  };
  const rows = byId(buildFreshness({ now: NOW, inputs }));
  assert.equal(rows["scheduler-heartbeat"].state, "not-measured");
  assert.match(rows["scheduler-heartbeat"].detail, /no readable time/);
  assert.equal(rows["merge-desk"].state, "not-measured");
  assert.match(rows["merge-desk"].detail, /in the future/);
});

test("push-check queue: count and oldest wait; empty is ok; a long wait is stale", () => {
  const empty = byId(buildFreshness({ now: NOW, inputs: { heavySlot: { tickets: [] } } }));
  assert.equal(empty["push-queue"].state, "ok");
  assert.equal(empty["push-queue"].value, "empty");
  assert.equal(empty["push-queue"].ageMs, 0);

  const busy = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        heavySlot: { tickets: [{ queuedAtMs: NOW - 5 * MIN }, { queuedAtMs: NOW - 50 * MIN }] },
      },
    }),
  );
  assert.equal(busy["push-queue"].state, "stale");
  assert.equal(busy["push-queue"].ageMs, 50 * MIN);
  assert.match(busy["push-queue"].value, /^2 waiting, oldest 50 min$/);
});

test("disk rows: below 10 GB free is stale; a remote reading also goes stale with age", () => {
  const rows = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        disks: [
          { machine: "laptop", freeGb: 20.1, at: ago(0), local: true },
          { machine: "macmini", freeGb: 8.2, at: ago(MIN) },
          { machine: "pc", freeGb: 50, at: ago(2 * HOUR) },
        ],
      },
    }),
  );
  assert.equal(rows["disk"].state, "ok");
  assert.match(rows["disk"].label, /laptop/);
  assert.equal(rows["disk"].value, "20.1 GB free");
  assert.equal(rows["disk-macmini"].state, "stale");
  assert.match(rows["disk-macmini"].detail, /under 10 GB/);
  assert.equal(rows["disk-pc"].state, "stale");
  assert.match(rows["disk-pc"].detail, /reading is old/);
});

test("public window: open with time left is ok; past its deadline while PUBLIC is stale", () => {
  const open = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        window: { openedAt: ago(10 * MIN), deadline: new Date(NOW + 35 * MIN).toISOString() },
      },
    }),
  );
  assert.equal(open["public-window"].state, "ok");
  assert.match(open["public-window"].value, /35 min left/);

  const late = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        visibility: "PUBLIC",
        window: { openedAt: ago(60 * MIN), deadline: ago(5 * MIN) },
      },
    }),
  );
  assert.equal(late["public-window"].state, "stale");
  assert.match(late["public-window"].value, /past the deadline/);

  const closed = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        visibility: "PRIVATE",
        window: { openedAt: ago(60 * MIN), deadline: ago(5 * MIN) },
      },
    }),
  );
  assert.equal(closed["public-window"].state, "ok");
  assert.match(closed["public-window"].value, /closed/);
});

test("code map and graph: a fleet record wins over the repo stamp", () => {
  const rows = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        codeMap: { at: ago(30 * HOUR) },
        graph: { at: ago(2 * HOUR) },
        fleet: { "code-map": { at: ago(HOUR) } },
      },
    }),
  );
  assert.equal(rows["code-map"].state, "ok");
  assert.equal(rows["code-map"].ageMs, HOUR);
  assert.equal(rows["code-map"].source, "fleet/code-map.json");
  assert.equal(rows["graph"].state, "ok");
});

test("stampOf reads at / ts / updatedAt / endedAt / generatedAt, in that order", () => {
  assert.equal(stampOf({ at: "2026-11-29T00:00:00Z", ts: "x" }), "2026-11-29T00:00:00Z");
  assert.equal(stampOf({ endedAt: "2026-11-29T01:00:00Z" }), "2026-11-29T01:00:00Z");
  assert.equal(stampOf({ generatedAt: "2026-11-29T02:00:00Z" }), "2026-11-29T02:00:00Z");
  assert.equal(stampOf({ other: 1 }), null);
  assert.equal(stampOf(null), null);
});

test("readFleetFile: JSON with no time falls back to the file mtime; bad JSON is reported, not thrown", () => {
  const dir = mkdtempSync(join(tmpdir(), "l5b-fleet-"));
  writeFileSync(join(dir, "merge-desk.json"), JSON.stringify({ ok: true }));
  const t = new Date("2026-11-29T22:00:00Z");
  utimesSync(join(dir, "merge-desk.json"), t, t);
  assert.equal(readFleetFile(dir, "merge-desk").at, t.toISOString());
  writeFileSync(join(dir, "graph.json"), "{not json");
  assert.match(readFleetFile(dir, "graph").readError, /not valid JSON/);
  assert.equal(readFleetFile(dir, "owner-ask"), null);
});

test("readFreshnessInputs reads the queue, the fleet folder, the code map and the window file", () => {
  const home = mkdtempSync(join(tmpdir(), "l5b-home-"));
  const slot = join(home, ".routeflow", "heavy-slot", "queue");
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, `${String(NOW - 7 * MIN).padStart(15, "0")}-123-abc.json`), "{}");
  writeFileSync(join(slot, "not-a-ticket.txt"), "");
  const fleet = join(home, ".routeflow", "fleet");
  mkdirSync(fleet, { recursive: true });
  writeFileSync(join(fleet, "scheduler-heartbeat.json"), JSON.stringify({ at: ago(MIN) }));
  writeFileSync(
    join(fleet, "disk-macmini.json"),
    JSON.stringify({ machine: "macmini", freeGb: 40, at: ago(MIN) }),
  );
  const repo = mkdtempSync(join(tmpdir(), "l5b-repo-"));
  mkdirSync(join(repo, ".claude", "code-map"), { recursive: true });
  writeFileSync(
    join(repo, ".claude", "code-map", "_meta.json"),
    JSON.stringify({ generatedAt: ago(HOUR) }),
  );
  const specs = mkdtempSync(join(tmpdir(), "l5b-specs-"));
  mkdirSync(join(specs, "ops"), { recursive: true });
  writeFileSync(
    join(specs, "ops", "visibility-window.json"),
    JSON.stringify({ openedAt: ago(MIN), deadline: new Date(NOW + HOUR).toISOString() }),
  );

  const inputs = readFreshnessInputs({
    env: {},
    home,
    repoDir: repo,
    specsDir: specs,
    machine: "laptop",
    statfs: () => ({ bavail: 5n * 1024n * 1024n, bsize: 4096n }),
    now: NOW,
  });
  assert.deepEqual(
    inputs.heavySlot.tickets.map((t) => t.queuedAtMs),
    [NOW - 7 * MIN],
  );
  assert.equal(inputs.fleet["scheduler-heartbeat"].at, ago(MIN));
  assert.equal(inputs.codeMap.at, ago(HOUR));
  assert.equal(inputs.window.deadline, new Date(NOW + HOUR).toISOString());
  const disks = Object.fromEntries(inputs.disks.map((d) => [d.machine, d]));
  assert.equal(disks.laptop.local, true);
  assert.equal(Math.round(disks.laptop.freeGb), 20);
  assert.equal(disks.macmini.freeGb, 40);

  const rows = byId(buildFreshness({ now: NOW, inputs }));
  assert.equal(rows["push-queue"].value, "1 waiting, oldest 7 min");
  assert.equal(rows["scheduler-heartbeat"].state, "ok");
  assert.equal(rows["merge-desk"].state, "not-measured");
});

// The "Code map refresh" row measures the fleet job (code-map-refresh), not hand landings: since the
// generator writes only its own `generated` block, the top-level generatedAt moves only on a hand
// landing (validate-code-map --stamp). generated.generatedAt wins; the top-level one is the fallback
// for a map that has never had an auto refresh.
test("readFreshnessInputs: the code-map row reads generated.generatedAt before the hand landing's stamp", () => {
  const read = (meta) => {
    const repo = mkdtempSync(join(tmpdir(), "l5b-repo-"));
    mkdirSync(join(repo, ".claude", "code-map"), { recursive: true });
    writeFileSync(join(repo, ".claude", "code-map", "_meta.json"), JSON.stringify(meta));
    const home = mkdtempSync(join(tmpdir(), "l5b-home-"));
    return readFreshnessInputs({ env: {}, home, repoDir: repo, machine: "pc", now: NOW });
  };
  const both = read({
    mappedSha: "770a8a2465",
    generatedAt: ago(30 * HOUR),
    generated: { sha: "1111111111", generatedAt: ago(HOUR) },
  });
  assert.equal(both.codeMap.at, ago(HOUR), "the job's own stamp, not the 30 h old hand landing");
  const rows = byId(buildFreshness({ now: NOW, inputs: both }));
  assert.equal(rows["code-map"].state, "ok");
  assert.match(rows["code-map"].source, /generated\.generatedAt/);

  const handOnly = read({ mappedSha: "770a8a2465", generatedAt: ago(2 * HOUR) });
  assert.equal(handOnly.codeMap.at, ago(2 * HOUR), "no auto refresh yet: the hand stamp");
  assert.match(byId(buildFreshness({ now: NOW, inputs: handOnly }))["code-map"].source, /hand/);
});

test("readFreshnessInputs on a machine with none of the folders: every row not measured, no throw", () => {
  const inputs = readFreshnessInputs({
    env: {},
    home: mkdtempSync(join(tmpdir(), "l5b-empty-")),
    repoDir: null,
    specsDir: null,
    machine: "cloud",
    statfs: () => {
      throw new Error("no statfs");
    },
    now: NOW,
  });
  const rows = buildFreshness({ now: NOW, inputs });
  for (const r of rows) assert.equal(r.state, "not-measured", r.id);
});

// ---- R-431 fix round: L4's literal record shapes (scripts/fleet/jobs.mjs, launcher.mjs, probe.mjs @33aa007c09) ----

test("R-431 a: a heartbeat with ok:false, overall RED and a fresh at reads stale, citing the light", () => {
  const rows = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        fleet: {
          "scheduler-heartbeat": {
            at: ago(MIN),
            ok: false,
            overall: "RED",
            checkout: "C:/x",
            head: "abc",
          },
        },
      },
    }),
  );
  assert.equal(rows["scheduler-heartbeat"].state, "stale");
  assert.match(rows["scheduler-heartbeat"].detail, /not ok/);
  assert.match(rows["scheduler-heartbeat"].detail, /RED/);
});

test("R-431 b: the launcher failed after a good run (at = last good, failedAt, reason) reads stale now", () => {
  const rows = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        fleet: {
          "scheduler-heartbeat": {
            at: ago(2 * MIN),
            failedAt: ago(0),
            ok: false,
            overall: "RED",
            reason: "jobs.mjs missing at C:/x",
            checkout: "C:/x",
          },
        },
      },
    }),
  );
  assert.equal(rows["scheduler-heartbeat"].state, "stale");
  assert.match(rows["scheduler-heartbeat"].detail, /jobs\.mjs missing/);
  assert.match(rows["scheduler-heartbeat"].detail, /failed at/);
});

test("R-431 c: at:null is 'never ran' and reads stale, never the file mtime", () => {
  const dir = mkdtempSync(join(tmpdir(), "l5b-hb-"));
  writeFileSync(
    join(dir, "scheduler-heartbeat.json"),
    JSON.stringify({
      at: null,
      failedAt: ago(0),
      ok: false,
      overall: "RED",
      reason: "jobs.mjs missing at (no checkout given)",
      checkout: null,
    }),
  );
  const rec = readFleetFile(dir, "scheduler-heartbeat");
  assert.equal(rec.at, null, "a null at stays null: no mtime fallback");
  const rows = byId(
    buildFreshness({ now: NOW, inputs: { fleet: { "scheduler-heartbeat": rec } } }),
  );
  assert.equal(rows["scheduler-heartbeat"].state, "stale");
  assert.match(rows["scheduler-heartbeat"].detail, /never ran/);
  // Even a record with at:null and no ok field is never green.
  const bare = byId(
    buildFreshness({ now: NOW, inputs: { fleet: { "merge-desk": { at: null } } } }),
  );
  assert.equal(bare["merge-desk"].state, "stale");
});

test("jobs: a row per jobs/<id>.json; red on ok:false or past twice the interval; unknown interval is not measured", () => {
  const rows = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        jobs: [
          { id: "runner-refresh", finishedAt: ago(4 * MIN), ok: true, everyMinutes: 5, tail: "ok" },
          { id: "desk-dry-run", finishedAt: ago(25 * MIN), ok: true, everyMinutes: 10, tail: "ok" },
          {
            id: "watchdog-alive",
            finishedAt: ago(MIN),
            ok: false,
            exitCode: 1,
            everyMinutes: 5,
            tail: "no lock",
          },
          { id: "mystery", finishedAt: ago(3 * HOUR), ok: true, everyMinutes: null, tail: "" },
          { id: "never-run", missing: true, everyMinutes: 30 },
        ],
      },
    }),
  );
  assert.equal(rows["job-runner-refresh"].state, "ok");
  assert.equal(rows["job-runner-refresh"].limitMs, 10 * MIN);
  assert.equal(rows["job-desk-dry-run"].state, "stale");
  assert.match(rows["job-desk-dry-run"].detail, /twice its 10 min interval/);
  assert.equal(rows["job-watchdog-alive"].state, "stale");
  assert.match(rows["job-watchdog-alive"].detail, /exit 1/);
  assert.match(rows["job-watchdog-alive"].detail, /no lock/);
  assert.equal(rows["job-mystery"].state, "not-measured");
  assert.match(rows["job-mystery"].detail, /interval unknown/);
  assert.equal(rows["job-never-run"].state, "not-measured");
});

test("freshnessAlarms: one warn alarm per stale row, none for ok or not measured", () => {
  const rows = buildFreshness({
    now: NOW,
    inputs: {
      heavySlot: { tickets: [] },
      fleet: {
        "scheduler-heartbeat": { at: ago(MIN), ok: false, overall: "RED" },
        "merge-desk": { at: ago(MIN) },
      },
    },
  });
  const alarms = freshnessAlarms(rows);
  assert.deepEqual(
    alarms.map((a) => a.id),
    ["freshness-stale:scheduler-heartbeat"],
  );
  const a = alarms[0];
  assert.equal(a.kind, "freshness-stale");
  assert.equal(a.severity, "warn");
  assert.match(a.message, /^Scheduler heartbeat: /);
  for (const k of ["suggest", "item", "lane", "pr", "branch", "source"])
    assert.equal(a[k], null, k);
});

test("readFreshnessInputs: jobs from fleet/jobs with intervals from the repo's jobs.json; own disk file not doubled", () => {
  const home = mkdtempSync(join(tmpdir(), "l5b-home2-"));
  const fleet = join(home, ".routeflow", "fleet");
  mkdirSync(join(fleet, "jobs"), { recursive: true });
  writeFileSync(
    join(fleet, "jobs", "runner-refresh.json"),
    JSON.stringify({
      id: "runner-refresh",
      at: ago(MIN),
      startedAt: ago(2 * MIN),
      finishedAt: ago(MIN),
      exitCode: 0,
      ok: true,
      timedOut: false,
      tail: "ok",
    }),
  );
  writeFileSync(join(fleet, "jobs", "runner-refresh.running"), "{}");
  writeFileSync(
    join(fleet, "disk-laptop.json"),
    JSON.stringify({ machine: "laptop", freeGb: 3, at: ago(MIN) }),
  );
  writeFileSync(
    join(fleet, "disk-pc.json"),
    JSON.stringify({ machine: "pc", freeGb: 40, at: ago(MIN) }),
  );
  const repo = mkdtempSync(join(tmpdir(), "l5b-repo2-"));
  mkdirSync(join(repo, "scripts", "fleet"), { recursive: true });
  writeFileSync(
    join(repo, "scripts", "fleet", "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        { id: "runner-refresh", everyMinutes: 5, machine: "any" },
        { id: "desk-dry-run", everyMinutes: 10, machine: "win32" },
        { id: "mac-only", everyMinutes: 10, machine: "darwin" },
      ],
    }),
  );
  writeFileSync(
    join(repo, "scripts", "fleet", "config.json"),
    JSON.stringify({ machine: { hosts: { HOSTX: "laptop" }, default: "pc" } }),
  );
  const inputs = readFreshnessInputs({
    env: {},
    home,
    repoDir: repo,
    specsDir: null,
    machine: "ops-machine-id",
    hostname: "HOSTX",
    platform: "win32",
    statfs: () => ({ bavail: 5n * 1024n * 1024n, bsize: 4096n }),
    now: NOW,
  });
  const jobs = Object.fromEntries(inputs.jobs.map((j) => [j.id, j]));
  assert.equal(jobs["runner-refresh"].everyMinutes, 5);
  assert.equal(jobs["runner-refresh"].ok, true);
  assert.equal(jobs["desk-dry-run"].missing, true, "a job for this platform with no record yet");
  assert.equal(jobs["mac-only"], undefined, "a job for another platform is not listed");
  const disks = inputs.disks.map((d) => `${d.machine}${d.local ? "*" : ""}`).sort();
  assert.deepEqual(
    disks,
    ["laptop*", "pc"],
    "the local disk is named by L4's rule and its own file is skipped",
  );
});

// ── R-432 fix round ──────────────────────────────────────────────────────────
test("R-432 MED-1: a job with no known interval is never ok, however old its good run", () => {
  const rows = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        jobs: [
          { id: "old-good", finishedAt: ago(3 * 24 * HOUR), ok: true, everyMinutes: null },
          { id: "fresh-good", finishedAt: ago(MIN), ok: true },
          { id: "failed", finishedAt: ago(MIN), ok: false, exitCode: 2, everyMinutes: null },
        ],
      },
    }),
  );
  assert.equal(rows["job-old-good"].state, "not-measured");
  assert.match(rows["job-old-good"].detail, /interval unknown/);
  assert.match(rows["job-old-good"].detail, /3 d ago/);
  assert.equal(rows["job-fresh-good"].state, "not-measured");
  // A failure is still a failure without an interval.
  assert.equal(rows["job-failed"].state, "stale");
  assert.match(rows["job-failed"].detail, /exit 2/);
});

test("R-432 MED-2: past the deadline only an explicit PRIVATE is closed; unknown visibility is stale", () => {
  const win = { openedAt: ago(2 * HOUR), deadline: ago(HOUR) };
  const rowFor = (visibility) =>
    byId(buildFreshness({ now: NOW, inputs: { window: win, visibility } }))["public-window"];
  for (const v of [null, undefined, "", "INTERNAL", "unknown"]) {
    const r = rowFor(v);
    assert.equal(r.state, "stale", `visibility ${JSON.stringify(v)}`);
    assert.doesNotMatch(r.value, /closed/, `visibility ${JSON.stringify(v)}`);
    assert.match(r.detail, /visibility unknown/, `visibility ${JSON.stringify(v)}`);
  }
  assert.equal(rowFor("PRIVATE").state, "ok");
  assert.equal(rowFor("private").state, "ok");
  assert.equal(rowFor("PUBLIC").state, "stale");
});

test("R-432 LOW-1: a job finishedAt or a remote disk reading in the future is not measured", () => {
  const future = new Date(NOW + 10 * MIN).toISOString();
  const rows = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        jobs: [{ id: "clock-skew", finishedAt: future, ok: true, everyMinutes: 5 }],
        disks: [{ machine: "macmini", freeGb: 40, at: future }],
      },
    }),
  );
  assert.equal(rows["job-clock-skew"].state, "not-measured");
  assert.match(rows["job-clock-skew"].detail, /in the future/);
  assert.equal(rows["disk-macmini"].state, "not-measured");
  assert.match(rows["disk-macmini"].detail, /in the future/);
});

test("R-432 LOW-2: an error the record itself reports reads stale, not grey", () => {
  const rows = byId(
    buildFreshness({
      now: NOW,
      inputs: {
        fleet: { "merge-desk": { at: ago(MIN), error: "gh pr list failed" } },
        jobs: [{ id: "desk", finishedAt: ago(MIN), error: "spawn ENOENT", everyMinutes: 5 }],
      },
    }),
  );
  assert.equal(rows["merge-desk"].state, "stale");
  assert.match(rows["merge-desk"].detail, /gh pr list failed/);
  assert.equal(rows["job-desk"].state, "stale");
  assert.match(rows["job-desk"].detail, /spawn ENOENT/);
});

test("R-432 LOW-3: a record that exists but does not parse reads stale and raises an alarm", () => {
  const home = mkdtempSync(join(tmpdir(), "l5b-corrupt-"));
  const fleet = join(home, ".routeflow", "fleet");
  mkdirSync(join(fleet, "jobs"), { recursive: true });
  writeFileSync(join(fleet, "scheduler-heartbeat.json"), "{half a heartbeat");
  writeFileSync(join(fleet, "jobs", "desk.json"), "not json");
  writeFileSync(join(fleet, "disk-macmini.json"), "{");
  const inputs = readFreshnessInputs({
    env: {},
    home,
    machine: "laptop",
    statfs: () => ({ bavail: 5n * 1024n * 1024n, bsize: 4096n }),
    now: NOW,
  });
  const rows = byId(buildFreshness({ now: NOW, inputs }));
  for (const id of ["scheduler-heartbeat", "job-desk", "disk-macmini"]) {
    assert.equal(rows[id]?.state, "stale", id);
    assert.match(rows[id].detail, /unreadable/, id);
  }
  const alarms = freshnessAlarms(Object.values(rows)).map((a) => a.id);
  assert.ok(alarms.includes("freshness-stale:scheduler-heartbeat"), "heartbeat alarm");
  // An absent record is still not measured.
  assert.equal(rows["merge-desk"].state, "not-measured");
});

test("jobs: a paused job reads 'paused' (not measured, so no alarm), with since, reason and the flag file", () => {
  const rows = buildFreshness({
    now: NOW,
    inputs: {
      jobs: [
        {
          id: "desk-dry-run",
          finishedAt: ago(5 * HOUR),
          ok: false,
          exitCode: 1,
          everyMinutes: 10,
          paused: { since: ago(2 * HOUR), reason: "owner: disk work" },
        },
        {
          id: "never-run",
          missing: true,
          everyMinutes: 30,
          paused: { since: ago(MIN), reason: null },
        },
      ],
    },
  });
  const r = byId(rows);
  assert.equal(r["job-desk-dry-run"].state, "not-measured");
  assert.equal(r["job-desk-dry-run"].value, "paused");
  assert.match(r["job-desk-dry-run"].detail, /paused 2 h ago/);
  assert.match(r["job-desk-dry-run"].detail, /owner: disk work/);
  assert.match(r["job-desk-dry-run"].detail, /desk-dry-run\.paused/);
  assert.equal(r["job-never-run"].value, "paused");
  assert.deepEqual(
    freshnessAlarms(rows).filter((a) => /job-/.test(a.id)),
    [],
    "a deliberate pause raises no alarm",
  );
});

test("readFreshnessInputs: a jobs/<id>.paused flag rides on that job, with or without a run record", () => {
  const home = mkdtempSync(join(tmpdir(), "l5b-home-pause-"));
  const fleet = join(home, ".routeflow", "fleet");
  mkdirSync(join(fleet, "jobs"), { recursive: true });
  writeFileSync(
    join(fleet, "jobs", "runner-refresh.json"),
    JSON.stringify({ id: "runner-refresh", finishedAt: ago(MIN), ok: true, tail: "ok" }),
  );
  writeFileSync(join(fleet, "jobs", "runner-refresh.paused"), "owner: disk work\n");
  writeFileSync(join(fleet, "jobs", "desk-dry-run.paused"), "");
  const repo = mkdtempSync(join(tmpdir(), "l5b-repo-pause-"));
  mkdirSync(join(repo, "scripts", "fleet"), { recursive: true });
  writeFileSync(
    join(repo, "scripts", "fleet", "jobs.json"),
    JSON.stringify({
      jobs: [
        { id: "runner-refresh", everyMinutes: 5, machine: "any" },
        { id: "desk-dry-run", everyMinutes: 10, machine: "any" },
      ],
    }),
  );
  const inputs = readFreshnessInputs({
    env: {},
    home,
    repoDir: repo,
    machine: "m",
    platform: "win32",
    statfs: () => ({ bavail: 100n * 1024n * 1024n, bsize: 4096n }),
    now: NOW,
  });
  const jobs = Object.fromEntries(inputs.jobs.map((j) => [j.id, j]));
  assert.equal(jobs["runner-refresh"].paused.reason, "owner: disk work");
  assert.ok(Number.isFinite(Date.parse(jobs["runner-refresh"].paused.since)));
  assert.equal(jobs["desk-dry-run"].missing, true);
  assert.equal(jobs["desk-dry-run"].paused.reason, null);
});
