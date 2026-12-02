// ops-selfcheck: every 15 min, what Ops shows is compared with ground truth; drift is RED.
import test from "node:test";
import assert from "node:assert/strict";
import { compare, confirmed, parseQueue, runSelfcheck } from "../bin/ops-selfcheck.mjs";

const NOW = Date.parse("2026-12-01T09:00:00Z");
const SHA = "a".repeat(40);
const snap = (over = {}) => ({
  generatedAt: new Date(NOW - 30_000).toISOString(),
  machine: "windows",
  ci: { master: { sha: SHA }, visibility: "PUBLIC" },
  prs: {
    open: [
      { number: 1, headSha: "1".repeat(40) },
      { number: 2, headSha: "2".repeat(40) },
    ],
  },
  freshness: [
    { id: "push-queue", value: "2 waiting, oldest 4 min" },
    { id: "disk", value: "18 GB free" },
  ],
  machines: [
    { session: "s1", machine: "windows", lastActiveAt: new Date(NOW - 600_000).toISOString() },
  ],
  ...over,
});
const truth = (over = {}) => ({
  masterSha: SHA,
  visibility: "PUBLIC",
  openPrs: [
    { number: 1, headSha: "1".repeat(40) },
    { number: 2, headSha: "2".repeat(40) },
  ],
  queue: 2,
  diskGb: 18.4,
  sessions: [
    { sessionId: "s1", machine: "windows", lastActiveAt: new Date(NOW - 600_000).toISOString() },
  ],
  ...over,
});
const fields = (d) => d.map((x) => x.field).sort();

test("compare: a snapshot that matches ground truth has no drift", () => {
  assert.deepEqual(compare(snap(), truth(), NOW), []);
});

test("compare: each shown-vs-true mismatch is one drift line with both values", () => {
  const d = compare(
    snap(),
    truth({
      masterSha: "b".repeat(40),
      visibility: "PRIVATE",
      openPrs: [
        { number: 1, headSha: "9".repeat(40) },
        { number: 3, headSha: "3".repeat(40) },
      ],
      queue: 0,
      diskGb: 9.1,
    }),
    NOW,
  );
  assert.deepEqual(fields(d), [
    "disk",
    "master-sha",
    "pr-head #1",
    "pr-missing #3",
    "pr-not-open #2",
    "push-queue",
    "visibility",
  ]);
  const v = d.find((x) => x.field === "visibility");
  assert.equal(v.shown, "PUBLIC");
  assert.equal(v.truth, "PRIVATE");
});

test("compare: an old snapshot is drift on its own", () => {
  const d = compare(snap({ generatedAt: new Date(NOW - 600_000).toISOString() }), truth(), NOW);
  assert.deepEqual(fields(d), ["snapshot-age"]);
});

test("compare: tolerances: queue +-1, disk +-2 GB, a session active in the last 5 min may lag", () => {
  assert.deepEqual(compare(snap(), truth({ queue: 3, diskGb: 16.5 }), NOW), []);
  const recent = {
    sessionId: "s2",
    machine: "windows",
    lastActiveAt: new Date(NOW - 60_000).toISOString(),
  };
  assert.deepEqual(compare(snap(), truth({ sessions: [...truth().sessions, recent] }), NOW), []);
  const missed = {
    sessionId: "s3",
    machine: "windows",
    lastActiveAt: new Date(NOW - 900_000).toISOString(),
  };
  assert.deepEqual(
    fields(compare(snap(), truth({ sessions: [...truth().sessions, missed] }), NOW)),
    ["session s3"],
  );
  // other machines' sessions and sessions idle for over an hour are not this check's business
  const other = {
    sessionId: "s4",
    machine: "laptop",
    lastActiveAt: new Date(NOW - 900_000).toISOString(),
  };
  const idle = {
    sessionId: "s5",
    machine: "windows",
    lastActiveAt: new Date(NOW - 7_200_000).toISOString(),
  };
  assert.deepEqual(compare(snap(), truth({ sessions: [other, idle] }), NOW), []);
});

test("compare: an unmeasured truth (null) is skipped, never drift", () => {
  const t = {
    masterSha: null,
    visibility: null,
    openPrs: null,
    queue: null,
    diskGb: null,
    sessions: null,
  };
  assert.deepEqual(compare(snap(), t, NOW), []);
});

test("parseQueue: counts the live queue lines of heavy-slot status", () => {
  assert.equal(
    parseQueue("holder: x\nqueue 1 of 3: verify\nqueue 2 of 3: push\nqueue 3 of 3: x"),
    3,
  );
  assert.equal(parseQueue("holder: verify on x"), 0);
  assert.equal(parseQueue(""), null);
});

test("confirmed: only drift seen in both passes counts (a push between polls is not drift)", () => {
  const a = [
    { field: "master-sha", shown: "x", truth: "y" },
    { field: "visibility", shown: "PUBLIC", truth: "PRIVATE" },
  ];
  const b = [{ field: "visibility", shown: "PUBLIC", truth: "PRIVATE" }];
  assert.deepEqual(confirmed(a, b), b);
});

test("runSelfcheck: drift twice -> RED with the list; drift once -> OK", async () => {
  let n = 0;
  const deps = {
    now: () => NOW,
    snapshot: async () => snap(),
    truth: async () => truth(n++ === 0 ? { visibility: "PRIVATE" } : {}),
    wait: async () => {},
    write: () => {},
  };
  const once = await runSelfcheck(deps);
  assert.equal(once.ok, true);
  n = 0;
  const twice = await runSelfcheck({
    ...deps,
    truth: async () => truth({ visibility: "PRIVATE" }),
  });
  assert.equal(twice.ok, false);
  assert.match(twice.line, /1 drift: visibility shows PUBLIC, truth PRIVATE/);
  const down = await runSelfcheck({ ...deps, snapshot: async () => null });
  assert.equal(down.ok, false);
  assert.match(down.line, /monitor unreachable/);
});

test("parseQueue counts priority waiters too (heavy-slot prints them as 'queue N of M (priority):')", () => {
  const text = [
    "holder: verify on feat/x — pid 1, 3.0 min, heartbeat 9s ago (slot-1.lock)",
    "queue 1 of 3 (priority): infra-ops-c1-ci on infra/ops-writer-fix — pid 12060, waiting 13.1 min",
    "queue 2 of 3: verify on fix/a — pid 31284, waiting 9.0 min",
    "queue 3 of 3: local:test:db on fix/b — pid 6352, waiting 5.4 min",
  ].join("\n");
  assert.equal(parseQueue(text), 3);
});
