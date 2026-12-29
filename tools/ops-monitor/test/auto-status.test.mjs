// auto-status: statuses written from polled PR + deploy facts. planAutoStatus is pure; runAutoStatus is the IO shell.
import "./local-tree.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fold } from "../lib/fold.mjs";
import { validateEvent } from "../lib/schema.mjs";
import {
  AUTO_STATUS_ACTOR,
  GRACE_MS,
  MAX_EVENTS_PER_RUN,
  autoStatusOnce,
  planAutoLinks,
  planAutoStatus,
  runAutoStatus,
} from "../lib/auto-status.mjs";

const NOW = Date.parse("2026-10-28T12:00:00Z");
const H = 3600_000;
const iso = (ms) => new Date(ms).toISOString();
let seq = 0;
function ev(kind, item, data, { at, lane = "pc-lane", actor = "t" } = {}) {
  const ms = at ?? NOW - 48 * H + seq * 1000;
  return {
    v: 1,
    id: `box-${String(ms).padStart(13, "0")}-${(seq++).toString(36).padStart(4, "0")}`,
    ts: iso(ms),
    machine: "box",
    actor,
    lane,
    kind,
    item,
    data,
  };
}
/** An item at `status` with explicit PR links, all of it older than the grace window by default. */
function item(id, { status = "building", prs = [], at = NOW - 48 * H, extra = [] } = {}) {
  return [
    ev("item.new", id, { title: `Item ${id}`, type: "feature" }, { at }),
    ...(prs.length ? [ev("link", id, { prs }, { at: at + 1000 })] : []),
    ...(status !== "planned" ? [ev("status", id, { status }, { at: at + 2000 })] : []),
    ...extra,
  ];
}
const merged = (number, mergedAt, o = {}) => ({
  number,
  title: `PR ${number}`,
  branch: `feat/p${number}`,
  base: "master",
  mergedAt: iso(mergedAt),
  mergeSha: `m${number}`.padEnd(40, "0"),
  ...o,
});
const open = (number, o = {}) => ({
  number,
  title: `PR ${number}`,
  branch: `feat/p${number}`,
  draft: false,
  ...o,
});
const deploy = (service, createdAt, status = "SUCCESS") => ({
  service,
  status,
  sha: null,
  createdAt: iso(createdAt),
});
const plan = (events, { open: o = [], merged: m = [], deploys = [], extra = {} } = {}) =>
  planAutoStatus({
    state: fold(events),
    events,
    prs: { open: o, merged: m },
    deploys,
    master: null,
    now: NOW,
    machine: "box",
    ...extra,
  });
const statusesOf = (r) => r.events.map((e) => `${e.item}:${e.data.status}`);

test("the events are valid status events from the auto-status actor, naming the PRs in the note", () => {
  const events = item("5", { prs: [11] });
  const r = plan(events, { merged: [merged(11, NOW - 10 * H)] });
  assert.equal(r.events.length, 1);
  const e = r.events[0];
  assert.deepEqual(validateEvent(e).errors, []);
  assert.equal(e.actor, AUTO_STATUS_ACTOR);
  assert.equal(e.kind, "status");
  assert.equal(e.lane, null);
  assert.equal(e.data.status, "shipping");
  assert.match(e.data.note, /^auto-status: PR #11 /);
});

test("all linked PRs merged -> shipping (red on master: nothing wrote it)", () => {
  const events = [...item("5", { prs: [11, 12] })];
  const both = plan(events, { merged: [merged(11, NOW - 10 * H), merged(12, NOW - 9 * H)] });
  assert.deepEqual(statusesOf(both), ["5:shipping"]);
  // one still open: the item is not shipped; the open PR is what shows (review)
  const one = plan(events, { merged: [merged(11, NOW - 10 * H)], open: [open(12)] });
  assert.deepEqual(statusesOf(one), ["5:review"]);
  const shipping = plan(item("6", { status: "shipping", prs: [13, 14] }), {
    merged: [merged(13, NOW - 10 * H)],
    open: [open(14)],
  });
  assert.deepEqual(statusesOf(shipping), []);
});

test("a linked PR the monitor cannot see is not read as merged", () => {
  const r = plan(item("5", { prs: [11, 99] }), { merged: [merged(11, NOW - 10 * H)] });
  assert.deepEqual(statusesOf(r), []);
});

test("merged at or before the latest SUCCESS api+web deploy -> live; after it -> shipping", () => {
  const ev1 = item("5", { status: "shipping", prs: [11] });
  const deploys = [deploy("api", NOW - 5 * H), deploy("web", NOW - 5 * H)];
  assert.deepEqual(
    statusesOf(plan(ev1, { merged: [merged(11, NOW - 6 * H, { closes: ["5"] })], deploys })),
    ["5:live"],
  );
  assert.deepEqual(
    statusesOf(plan(ev1, { merged: [merged(11, NOW - 4 * H, { closes: ["5"] })], deploys })),
    [],
  );
  // from an earlier status the first step is shipping when the deploy has not covered it
  const early = item("6", { status: "review", prs: [12] });
  assert.deepEqual(
    statusesOf(plan(early, { merged: [merged(12, NOW - 4 * H, { closes: ["6"] })], deploys })),
    ["6:shipping"],
  );
  // a failed deploy is no deploy
  const failed = [deploy("api", NOW - 5 * H, "FAILED"), deploy("web", NOW - 5 * H, "FAILED")];
  assert.deepEqual(
    statusesOf(
      plan(ev1, { merged: [merged(11, NOW - 6 * H, { closes: ["5"] })], deploys: failed }),
    ),
    [],
  );
});

test("live needs every service's latest SUCCESS deploy: a failed web build with api redeployed is not live", () => {
  const ev1 = item("5", { status: "shipping", prs: [11] });
  const m = [merged(11, NOW - 6 * H, { closes: ["5"] })];
  // api redeployed after the merge, web's last good deploy is older than the merge, web's newer build failed
  const partial = [
    deploy("@routeflow/api", NOW - 1 * H),
    deploy("@routeflow/web", NOW - 1 * H, "FAILED"),
    deploy("@routeflow/web", NOW - 8 * H),
  ];
  assert.deepEqual(statusesOf(plan(ev1, { merged: m, deploys: partial })), []);
  // web building or failed right now (Railway reports only the latest row): nothing is live
  const webRed = [
    deploy("@routeflow/api", NOW - 1 * H),
    deploy("@routeflow/web", NOW - 1 * H, "FAILED"),
  ];
  assert.deepEqual(statusesOf(plan(ev1, { merged: m, deploys: webRed })), []);
  // control: both services green after the merge -> live
  const both = [deploy("@routeflow/api", NOW - 1 * H), deploy("@routeflow/web", NOW - 2 * H)];
  assert.deepEqual(statusesOf(plan(ev1, { merged: m, deploys: both })), ["5:live"]);
  // a row naming neither service (GitHub's "routeflow / production") is not a deploy of either
  const other = [deploy("routeflow / production", NOW - 1 * H)];
  assert.deepEqual(statusesOf(plan(ev1, { merged: m, deploys: other })), []);
  // no web row at all proves nothing about web
  const apiOnly = [deploy("@routeflow/api", NOW - 1 * H)];
  assert.deepEqual(statusesOf(plan(ev1, { merged: m, deploys: apiOnly })), []);
});

test("the board's deployed cut (not strict) leaves out a service that is building, and takes the earliest of the rest", async () => {
  const { deployCut } = await import("../lib/snapshot.mjs");
  const building = [
    deploy("@routeflow/api", NOW - 3 * H),
    deploy("@routeflow/web", NOW - 1 * H, "BUILDING"),
  ];
  assert.equal(deployCut(building, [], null), NOW - 3 * H);
  assert.equal(deployCut(building, [], null, { strict: true }), -Infinity);
  const both = [deploy("@routeflow/api", NOW - 1 * H), deploy("@routeflow/web", NOW - 4 * H)];
  assert.equal(deployCut(both, [], null), NOW - 4 * H);
});

test("an open linked PR -> review; a draft is not review", () => {
  const events = item("5", { status: "building", prs: [11] });
  assert.deepEqual(statusesOf(plan(events, { open: [open(11)] })), ["5:review"]);
  assert.deepEqual(statusesOf(plan(events, { open: [open(11, { draft: true })] })), []);
  const planned = item("6", { status: "planned", prs: [12] });
  assert.deepEqual(statusesOf(plan(planned, { open: [open(12)] })), ["6:review"]);
});

test("forward-only: ready, shipping, live, verified never go back to a lower rule", () => {
  for (const status of ["ready", "shipping", "live", "verified"]) {
    const r = plan(item("5", { status, prs: [11] }), { open: [open(11)] });
    assert.deepEqual(statusesOf(r), [], `open PR must not move ${status}`);
  }
  const live = plan(item("6", { status: "live", prs: [12] }), {
    merged: [merged(12, NOW - 9 * H)],
  });
  assert.deepEqual(statusesOf(live), []);
  const ver = plan(item("7", { status: "verified", prs: [13] }), {
    merged: [merged(13, NOW - 9 * H)],
    deploys: [deploy("api", NOW - 1 * H), deploy("web", NOW - 1 * H)],
  });
  assert.deepEqual(statusesOf(ver), []);
});

test("parked, dropped and blocked items are skipped", () => {
  for (const status of ["parked", "dropped"]) {
    const r = plan(item("5", { status, prs: [11] }), { merged: [merged(11, NOW - 9 * H)] });
    assert.deepEqual(statusesOf(r), [], status);
  }
  const blocked = [
    ...item("6", { status: "building", prs: [12] }),
    ev("blocked", "6", { by: "waiting on the owner" }, { at: NOW - 40 * H }),
  ];
  assert.deepEqual(statusesOf(plan(blocked, { merged: [merged(12, NOW - 9 * H)] })), []);
});

test("10 min grace (W-2314): an item a lane touched inside the window waits; after it, it moves", () => {
  const touched = [
    ...item("5", { status: "building", prs: [11] }),
    ev("note", "5", { text: "still going" }, { at: NOW - 5 * 60_000 }),
  ];
  const facts = { merged: [merged(11, NOW - 3 * H)] };
  assert.equal(GRACE_MS, 10 * 60_000);
  assert.deepEqual(statusesOf(plan(touched, facts)), []);
  const quiet = [
    ...item("6", { status: "building", prs: [12] }),
    ev("note", "6", { text: "done" }, { at: NOW - 15 * 60_000 }),
  ];
  assert.deepEqual(statusesOf(plan(quiet, { merged: [merged(12, NOW - 4 * H)] })), ["6:shipping"]);
});

test("never overrides a later explicit lane status (work reopened after the merge)", () => {
  const events = [
    ...item("5", { status: "shipping", prs: [11] }),
    ev("status", "5", { status: "building", note: "reopened" }, { at: NOW - 6 * H }),
  ];
  const r = plan(events, { merged: [merged(11, NOW - 8 * H)] });
  assert.deepEqual(statusesOf(r), []);
});

test("dedupe by item + status + PR: the same step is not written twice", () => {
  const events = item("5", { status: "building", prs: [11] });
  const facts = { merged: [merged(11, NOW - 10 * H)] };
  const first = plan(events, facts);
  assert.equal(first.events.length, 1);
  // the lane sets it back; the same fact must not re-fire
  const again = [
    ...events,
    { ...first.events[0], ts: iso(NOW - 5 * H) },
    ev("status", "5", { status: "building" }, { at: NOW - 3 * H }),
  ];
  assert.deepEqual(statusesOf(plan(again, facts)), []);
  // the same for review (no merge time to guard on): written once, then the lane lowers it
  const open1 = item("6", { status: "planned", prs: [12] });
  const review = plan(open1, { open: [open(12)] });
  assert.deepEqual(statusesOf(review), ["6:review"]);
  const lowered = [
    ...open1,
    { ...review.events[0], ts: iso(NOW - 6 * H) },
    ev("status", "6", { status: "building" }, { at: NOW - 3 * H }),
  ];
  assert.deepEqual(statusesOf(plan(lowered, { open: [open(12)] })), []);
});

test("explicit links only: a PR that merely names the item by branch or title is ignored", () => {
  const events = item("5", { status: "building", prs: [] });
  const r = plan(events, {
    merged: [merged(20, NOW - 10 * H, { branch: "feat/row-5", title: "fix row 5" })],
    open: [open(21, { branch: "feat/5-thing", title: "item 5" })],
  });
  assert.deepEqual(statusesOf(r), []);
});

test("a PR merged into a train branch lands when the train PR merges into master", () => {
  const events = item("5", { status: "building", prs: [11] });
  const member = merged(11, NOW - 12 * H, { base: "train/r1" });
  const notYet = plan(events, { merged: [member] });
  assert.deepEqual(statusesOf(notYet), []);
  const train = merged(30, NOW - 9 * H, { branch: "train/r1" });
  assert.deepEqual(statusesOf(plan(events, { merged: [member, train] })), ["5:shipping"]);
});

test("at most MAX_EVENTS_PER_RUN per run; the rest is reported as capped", () => {
  const events = [];
  const mergedPrs = [];
  for (let i = 1; i <= MAX_EVENTS_PER_RUN + 5; i++) {
    events.push(...item(String(i), { status: "building", prs: [100 + i] }));
    mergedPrs.push(merged(100 + i, NOW - 10 * H));
  }
  const r = plan(events, { merged: mergedPrs });
  assert.equal(r.events.length, MAX_EVENTS_PER_RUN);
  assert.equal(r.capped, 5);
});

test("runAutoStatus appends the planned events once, under the held lock, and not on a failed pull", async () => {
  const events = item("5", { status: "building", prs: [11] });
  const appended = [];
  const store = {
    readAllEvents: () => events,
    syncSpecs: async () => ({ ok: true }),
    appendEvents: async (evs, o) => {
      appended.push({ evs, o });
      return { events: evs, pushed: true, warnings: [] };
    },
  };
  const sources = {
    github: { data: { open: [], merged: [merged(11, NOW - 10 * H)], master: null } },
    railway: { data: { deploys: [] } },
  };
  const res = await runAutoStatus({
    dir: "/d",
    home: "/h",
    machine: "box",
    now: NOW,
    sources,
    store,
    lockHeld: true,
  });
  assert.equal(res.appended, 1);
  assert.equal(appended[0].evs[0].data.status, "shipping");
  assert.equal(appended[0].o.lockHeld, true);
  // no github data yet -> nothing, no append
  const none = await runAutoStatus({
    dir: "/d",
    home: "/h",
    machine: "box",
    now: NOW,
    sources: {},
    store,
    lockHeld: true,
  });
  assert.equal(none.appended, 0);
  assert.equal(appended.length, 1);
});

/** A fake store that records pulls, lock holds and appends. */
function onceStore(events, { pull = { ok: true }, busy = false } = {}) {
  const log = [];
  return {
    log,
    readAllEvents: () => events,
    syncSpecs: async () => (log.push("pull"), pull),
    appendEvents: async (evs, o) => {
      log.push(`append:${evs.length}:${o.lockHeld}`);
      return { events: evs, pushed: false, warnings: [] };
    },
    withSpecsLock: async (fn) => {
      if (busy) throw new Error("could not acquire specs lock /h/x within 5000 ms");
      log.push("lock");
      const r = await fn();
      log.push("unlock");
      return r;
    },
  };
}
const onceSources = () => ({
  github: { ok: true, data: { open: [], merged: [merged(11, NOW - 10 * H)], master: null } },
  railway: { data: { deploys: [] } },
});
const once = (store, o = {}) =>
  autoStatusOnce({
    dir: "/d",
    home: "/h",
    machine: "box",
    now: NOW,
    store,
    poll: async () => onceSources(),
    ...o,
  });

test("rf auto-status (F8): a dry pass plans the moves and never pulls, locks or appends", async () => {
  const store = onceStore(item("5", { status: "building", prs: [11] }));
  const res = await once(store);
  assert.equal(res.dry, true);
  assert.deepEqual(
    res.planned.map((e) => [e.item, e.data.status]),
    [["5", "shipping"]],
  );
  assert.deepEqual(store.log, []);
});

test("rf auto-status --apply: takes the specs lock, pulls, then appends under it; a failed pull appends nothing", async () => {
  const store = onceStore(item("5", { status: "building", prs: [11] }));
  const res = await once(store, { apply: true });
  assert.equal(res.appended, 1);
  assert.deepEqual(store.log, ["lock", "pull", "append:1:true", "unlock"]);
  const failed = onceStore(item("5", { status: "building", prs: [11] }), {
    pull: { ok: false, error: "conflict" },
  });
  const r2 = await once(failed, { apply: true });
  assert.equal(r2.appended, 0);
  assert.equal(r2.pullError, "conflict");
  assert.ok(!failed.log.some((l) => l.startsWith("append")));
});

test("rf auto-status: a GitHub poll that failed is reported, never read as nothing to move", async () => {
  const store = onceStore(item("5", { status: "building", prs: [11] }));
  const res = await once(store, {
    apply: true,
    poll: async () => ({ github: { ok: false, error: "gh failed (1): auth" } }),
  });
  assert.equal(res.ran, false);
  assert.match(res.reason, /github could not be read: gh failed/);
  assert.deepEqual(store.log, []);
});

test("rf auto-status --apply: a busy specs lock skips the pass (busy), and other lock errors still throw", async () => {
  const res = await once(onceStore(item("5", { status: "building", prs: [11] }), { busy: true }), {
    apply: true,
  });
  assert.deepEqual(res, { ran: false, reason: "busy" });
});

test("rf wires auto-status: the command, its usage line and the collector's one-shot poll", () => {
  const src = readFileSync(fileURLToPath(new URL("../bin/rf.mjs", import.meta.url)), "utf8");
  assert.match(src, /case "auto-status":/);
  assert.match(src, /auto-status \[--apply\]/);
  assert.match(src, /runOnce\("github"\)/);
});

test("the monitor server runs the step inside the specs pass", () => {
  const src = readFileSync(fileURLToPath(new URL("../server.mjs", import.meta.url)), "utf8");
  assert.match(src, /lib\/auto-status\.mjs/);
  assert.match(src, /name:\s*"auto-status"/);
  assert.match(src, /lookup: \(n\) => collector\.lookupPrs\(n\)/);
});

// ---------- W-2314: real-time board ----------

const planWith = (events, prs) =>
  planAutoStatus({
    state: fold(events),
    events,
    prs,
    deploys: [],
    master: null,
    now: NOW,
    machine: "box",
  });

test("W-2314 cause 2: a linked PR closed unmerged is ignored while another linked PR exists", () => {
  const events = item("5", { status: "review", prs: [11, 12] });
  const m = [merged(12, NOW - 3 * H)];
  assert.deepEqual(statusesOf(planWith(events, { open: [], merged: m })), []); // #11 unknown: blocks
  const closed = planWith(events, { open: [], merged: m, closed: [11] });
  assert.deepEqual(statusesOf(closed), ["5:shipping"]);
  assert.match(closed.events[0].data.note, /^auto-status: PR #12 /);
  // every linked PR closed: no move
  assert.deepEqual(statusesOf(planWith(events, { open: [], merged: [], closed: [11, 12] })), []);
});

/** runAutoStatus with a fake store and an injected lookup. */
async function runWithLookup(events, lookup, { merged: m = [] } = {}) {
  const appended = [];
  const store = {
    readAllEvents: () => events,
    syncSpecs: async () => ({ ok: true }),
    appendEvents: async (evs) => (appended.push(...evs), { events: evs, pushed: true }),
  };
  const res = await runAutoStatus({
    dir: "/d",
    home: "/h",
    machine: "box",
    now: NOW,
    sources: { github: { data: { open: [], merged: m, master: null } }, railway: { data: {} } },
    store,
    lookup,
  });
  return { res, appended };
}

test("W-2314 cause 1: a linked PR outside the polled merged window is looked up by number", async () => {
  const events = item("5", { status: "review", prs: [4696, 12] });
  const asked = [];
  const { res, appended } = await runWithLookup(
    events,
    async (nums) => (asked.push(nums), { merged: [merged(4696, NOW - 30 * H)], closed: [] }),
    { merged: [merged(12, NOW - 3 * H)] },
  );
  assert.deepEqual(asked, [[4696]]);
  assert.equal(res.appended, 1);
  assert.equal(appended[0].data.status, "shipping");
  assert.match(appended[0].data.note, /PR #4696, #12/);
});

test("W-2314: a failed lookup writes nothing and says why (fail open)", async () => {
  const events = item("5", { status: "review", prs: [4696] });
  const { res, appended } = await runWithLookup(events, async () => {
    throw new Error("rate limited");
  });
  assert.equal(res.appended, 0);
  assert.match(res.lookupError, /rate limited/);
  assert.equal(appended.length, 0);
});

test("W-2314: no lookup when every linked PR is already in the polled facts", async () => {
  const events = item("5", { status: "review", prs: [11] });
  let calls = 0;
  const { res } = await runWithLookup(events, async () => (calls++, { merged: [], closed: [] }), {
    merged: [merged(11, NOW - 3 * H)],
  });
  assert.equal(calls, 0);
  assert.equal(res.appended, 1);
});

test("W-2314 --catch-up: plans past the 20-event cap and looks up what the window lost", async () => {
  const events = [];
  for (let i = 1; i <= 25; i++)
    events.push(...item(String(100 + i), { status: "review", prs: [i] }));
  const mk = (extra) =>
    autoStatusOnce({
      dir: "/d",
      home: "/h",
      machine: "box",
      now: NOW,
      store: onceStore(events),
      poll: async () => ({
        github: { ok: true, data: { open: [], merged: [], master: null } },
        railway: { data: { deploys: [] } },
      }),
      lookup: async (nums) => ({ merged: nums.map((n) => merged(n, NOW - 5 * H)), closed: [] }),
      ...extra,
    });
  assert.equal((await mk({})).planned.length, MAX_EVENTS_PER_RUN);
  const all = await mk({ catchUp: true });
  assert.equal(all.planned.length, 25);
  assert.equal(all.capped, 0);
  // a failed lookup on a dry pass is reported, not read as nothing to move
  const bad = await mk({
    lookup: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(bad.ran, false);
  assert.match(bad.reason, /boom/);
});

test("W-2314 review MUST: gh exits 1 on a not-found PR yet prints the data; the lookup uses it", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createCollector } = await import("../lib/collector.mjs");
  const fix = readFileSync(
    fileURLToPath(new URL("./fixtures/collector-graphql.json", import.meta.url)),
    "utf8",
  );
  const exec = async (cmd, args) => {
    const q = args.find((a) => a.startsWith("query=")) ?? "";
    if (/p5: pullRequest/.test(q))
      return {
        code: 1,
        stderr: "gh: Could not resolve to a PullRequest with the number of 5.",
        stdout: JSON.stringify({
          data: { repository: { p5: null, p6: { number: 6, state: "CLOSED" } } },
          errors: [{ type: "NOT_FOUND", path: ["repository", "p5"], message: "not found" }],
        }),
      };
    return { code: 0, stdout: fix, stderr: "" };
  };
  const home = mkdtempSync(join(tmpdir(), "ops-"));
  const c = createCollector({ repoRoot: "/r", specsDir: "/s", exec, env: { RF_OPS_HOME: home } });
  await c.runOnce("github");
  const r = await c.lookupPrs([5, 6]);
  assert.deepEqual(r.closed.sort(), [5, 6]); // not found and closed are both ignored by the plan
  // a gh failure with no data still throws
  const bad = createCollector({
    repoRoot: "/r",
    specsDir: "/s",
    exec: async (cmd, args) =>
      args.some((a) => /p7: pullRequest/.test(a))
        ? { code: 1, stdout: "", stderr: "gh: rate limit" }
        : { code: 0, stdout: fix, stderr: "" },
    env: { RF_OPS_HOME: home },
  });
  await bad.runOnce("github");
  await assert.rejects(bad.lookupPrs([7]), /rate limit/);
});

test("W-2314 review: CLOSED and NOT_FOUND expire after a day, MERGED never", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { lookupPrs, NEGATIVE_TTL_MS } = await import("../lib/pr-lookup.mjs");
  const cacheFile = join(mkdtempSync(join(tmpdir(), "prl-")), "c.json");
  let asked = 0;
  const ask = async () => (
    asked++,
    {
      data: {
        repository: {
          p1: { number: 1, state: "CLOSED" },
          p2: null,
          p3: { number: 3, state: "MERGED", mergedAt: iso(NOW), mergeCommit: { oid: "a" } },
        },
      },
    }
  );
  const o = { numbers: [1, 2, 3], ask, cacheFile, owner: "o", repo: "r" };
  await lookupPrs({ ...o, now: NOW });
  await lookupPrs({ ...o, now: NOW + NEGATIVE_TTL_MS - 1 });
  assert.equal(asked, 1);
  const later = await lookupPrs({ ...o, now: NOW + NEGATIVE_TTL_MS + 1 });
  assert.equal(asked, 2);
  assert.equal(later.merged.length, 1);
  // a reply with no repository is an error, never "not found"
  await assert.rejects(
    lookupPrs({ ...o, numbers: [9], ask: async () => ({ data: {} }), now: NOW }),
    /no repository/,
  );
});

test("W-2314 review SHOULD 1: the dry pass says when no api/web deploy row means nothing can go live", async () => {
  const store = onceStore(item("5", { status: "building", prs: [11] }));
  const res = await once(store);
  assert.match(res.deployNote, /no SUCCESS deploy row for api and web/);
  const withDeploys = await once(store, {
    poll: async () => ({
      ...onceSources(),
      railway: { data: { deploys: [deploy("api", NOW - H), deploy("web", NOW - H)] } },
    }),
  });
  assert.equal(withDeploys.deployNote, null);
});

test("pr-lookup: batches, caches MERGED for good, CLOSED and NOT_FOUND for a day, never OPEN", async () => {
  const { mkdtempSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { lookupPrs, buildLookupQuery, LOOKUP_BATCH } = await import("../lib/pr-lookup.mjs");
  const cacheFile = join(mkdtempSync(join(tmpdir(), "prl-")), "sub", "pr-facts.json");
  const queries = [];
  const ask = async (q) => {
    queries.push(q);
    const repository = {};
    for (const m of q.matchAll(/p(\d+): pullRequest/g)) {
      const n = Number(m[1]);
      repository[`p${n}`] =
        n === 7
          ? { number: 7, state: "OPEN" }
          : n === 8
            ? { number: 8, state: "CLOSED" }
            : n === 9
              ? null
              : {
                  number: n,
                  state: "MERGED",
                  title: "t",
                  headRefName: `b${n}`,
                  baseRefName: "master",
                  mergedAt: iso(NOW),
                  url: "u",
                  mergeCommit: { oid: "abc" },
                };
    }
    return { data: { repository } };
  };
  const nums = Array.from({ length: LOOKUP_BATCH + 3 }, (_, i) => 100 + i);
  const all = [...nums, 7, 8, 9];
  const o = { cacheFile, owner: "o", repo: "r" };
  const r1 = await lookupPrs({ numbers: all, ask, ...o });
  assert.equal(queries.length, 2);
  assert.equal(r1.merged.length, nums.length);
  assert.deepEqual(r1.closed, [8, 9]); // closed and not-found (9 came back null)
  assert.equal(r1.merged[0].mergeSha, "abc");
  assert.ok(existsSync(cacheFile));
  queries.length = 0;
  const r2 = await lookupPrs({ numbers: all, ask, ...o });
  assert.equal(queries.length, 1);
  assert.match(queries[0], /p7:/);
  assert.doesNotMatch(queries[0], /p100:/);
  assert.equal(r2.merged.length, nums.length);
  assert.match(buildLookupQuery([5], "o", "r"), /pullRequest\(number: 5\)/);
  await assert.rejects(
    lookupPrs({
      numbers: [500],
      ask: async () => {
        throw new Error("boom");
      },
      ...o,
    }),
    /boom/,
  );
});

test("W-2314: rf wires --catch-up and the collector's lookup", () => {
  const rf = readFileSync(fileURLToPath(new URL("../bin/rf.mjs", import.meta.url)), "utf8");
  assert.match(rf, /catch-up/);
  assert.match(rf, /lookupPrs/);
});

// ---------- W-3585: the board is true by itself ----------

const DEPLOYED = [deploy("api", NOW - H), deploy("web", NOW - H)];
const LANDED = {
  merged: [merged(6111, NOW - 2 * H, { closes: ["W-1", "W-3361"] })],
  deploys: DEPLOYED,
};

test("W-3585 (W-3361's case): a linked PR that landed and deployed is shipping; live only by its Closes line", () => {
  const events = item("W-3361", { status: "review", prs: [6111] }); // linked by hand
  for (const closes of [undefined, [], ["W-1"]]) {
    const part = plan(events, { ...LANDED, merged: [merged(6111, NOW - 2 * H, { closes })] });
    assert.deepEqual(statusesOf(part), ["W-3361:shipping"]);
    assert.match(part.events[0].data.note, /PR #6111 merged to master/);
  }
  assert.deepEqual(statusesOf(plan(events, LANDED)), ["W-3361:live"]);
  const next = [...events, ev("link", "W-3361", { prs: [6150] })];
  const openToo = { ...LANDED, open: [open(6150)] };
  assert.deepEqual(statusesOf(plan(next, openToo)), [], "another linked PR is still open");
});

test("W-3585: the Closes line is read past the clip, from the poll and from a lookup by number", async () => {
  const body = `${"x".repeat(5000)}\nCloses W-1\n`;
  const node = { number: 7, state: "MERGED", title: "t", body, headRefName: "b" };
  const { parsePrGraphql } = await import("../lib/collector.mjs");
  const { parseLookup, buildLookupQuery } = await import("../lib/pr-lookup.mjs");
  const polled = parsePrGraphql({ data: { repository: { merged: { nodes: [node] } } } });
  assert.deepEqual(polled.merged[0].closes, ["W-1"]);
  assert.match(buildLookupQuery([7], "o", "r"), /\bbody\b/);
  assert.deepEqual(parseLookup({ data: { repository: { p7: node } } }, [7])[7].closes, ["W-1"]);
});

test("W-3585: an open child keeps the item from live, also with Closes; a finished one lets it go", () => {
  const child = (status) => [
    ...item("W-1", { status: "review", prs: [6111] }),
    ev("item.new", "W-2", { title: "Child", type: "feature", parent: "W-1", status }),
  ];
  for (const s of ["planned", "building", "shipping"])
    assert.deepEqual(statusesOf(plan(child(s), LANDED)), ["W-1:shipping"], s);
  for (const s of ["live", "verified", "parked", "dropped"])
    assert.deepEqual(statusesOf(plan(child(s), LANDED)), ["W-1:live"], s);
});

test("W-3585: an item taken back from live never returns by the same merge, only by a newer Closes", () => {
  for (const back of ["building", "shipping"]) {
    const events = [
      ...item("W-1", { status: "review", prs: [6111] }),
      ev("status", "W-1", { status: "live" }, { at: NOW - H, actor: AUTO_STATUS_ACTOR }),
      ev("status", "W-1", { status: back }, { at: NOW - H / 2 }),
      // a second, older merge linked afterwards: the PR set differs, the news does not
      ev("link", "W-1", { prs: [6100] }, { at: NOW - H / 2 + 1000 }),
    ];
    const old = [...LANDED.merged, merged(6100, NOW - 3 * H, { closes: ["W-1"] })];
    assert.deepEqual(statusesOf(plan(events, { ...LANDED, merged: old })), [], back);
    const more = [...events, ev("link", "W-1", { prs: [6150] }, { at: NOW - H / 2 + 2000 })];
    const newer = (closes) =>
      statusesOf(
        plan(more, {
          merged: [...old, merged(6150, NOW - H / 4, { closes })],
          deploys: [deploy("api", NOW - H / 8), deploy("web", NOW - H / 8)],
        }),
      );
    assert.deepEqual(newer([]), back === "building" ? ["W-1:shipping"] : [], back);
    assert.deepEqual(newer(["W-1"]), ["W-1:live"], back);
  }
});

test("W-3585: an open PR that names items is linked in the pass that sees it, once, and the item moves", async () => {
  let events = [...item("W-1"), ...item("W-2")];
  const prs = [open(70, { title: "fix(api): one press (W-1)", body: "Item W-1." })];
  const run = () =>
    runAutoStatus({
      dir: "/s",
      home: "/h",
      machine: "box",
      now: NOW,
      sources: { github: { ok: true, data: { open: prs, merged: [] } } },
      store: {
        readAllEvents: () => events,
        appendEvents: async (evs) => {
          for (const e of evs) assert.deepEqual(validateEvent(e).errors, []);
          events = [...events, ...evs];
          return { events: evs, pushed: true, warnings: [] };
        },
      },
    });
  assert.equal((await run()).appended, 2);
  const it = fold(events).items.get("W-1");
  assert.deepEqual([it.links.prs, it.status], [[70], "review"]);
  assert.equal(fold(events).items.get("W-2").status, "building");
  assert.equal((await run()).appended, 0, "seen again: nothing");
  assert.equal(new Set(events.map((e) => e.id)).size, events.length);
});

test("W-3585: a link typed by hand is not written again", () => {
  const args = { open: [open(70, { title: "x (W-1)" })], now: NOW, machine: "box" };
  assert.equal(planAutoLinks({ state: fold(item("W-1")), ...args }).length, 1);
  assert.deepEqual(planAutoLinks({ state: fold(item("W-1", { prs: [70] })), ...args }), []);
});
