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
  assert.match(readFleetFile(dir, "graph").error, /not valid JSON/);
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
