import test from "node:test";
import assert from "node:assert/strict";
import { reconcile, linkItemFor } from "../lib/reconcile.mjs";
import * as REC from "../lib/reconcile.mjs";
import { fold } from "../lib/fold.mjs";
import { LEGACY_CONFIG as DEFAULT_CONFIG } from "./legacy-config.mjs";

const NOW = Date.parse("2026-10-19T12:00:00Z");
const MIN = 60000;
const HOUR = 60 * MIN;

function item(id, over = {}) {
  return {
    id,
    title: `Item ${id}`,
    type: "feature",
    priority: "P2",
    status: "building",
    lane: null,
    train: null,
    area: null,
    parent: null,
    eta: null,
    gate: null,
    trainLabel: null,
    source: null,
    tags: [],
    members: [],
    related: [],
    links: { prs: [], branches: [], urls: [] },
    children: [],
    claimedBy: null,
    claimedAt: null,
    claimConflict: null,
    blocked: null,
    createdAt: 0,
    updatedAt: 0,
    history: [],
    overlay: false,
    ...over,
  };
}
function mkState(items = [], over = {}) {
  return {
    items: new Map(items.map((i) => [i.id, i])),
    lanes: new Map(),
    decisions: [],
    rulings: [],
    notes: [],
    pushes: [],
    prEvents: [],
    anomalies: [],
    eventCount: 0,
    lastEventAt: null,
    machines: {},
    ...over,
  };
}
const freshSources = () => ({
  specs: { ok: true, at: NOW - 10_000, intervalSec: 30 },
  github: { ok: true, at: NOW - 10_000, intervalSec: 45 },
  railway: { ok: true, at: NOW - 10_000, intervalSec: 120 },
});
const run = (over = {}) =>
  reconcile({
    state: mkState(),
    prs: { open: [], merged: [] },
    branches: [],
    sources: freshSources(),
    config: DEFAULT_CONFIG,
    now: NOW,
    ...over,
  });
const find = (alarms, id) => alarms.find((a) => a.id === id);

test("clean world has no alarms", () => {
  assert.deepEqual(run(), []);
});

test("status-behind-merge: warn within 24h, error after, exact id and suggestion", () => {
  const state = mkState([item("525", { links: { prs: ["3467"], branches: [], urls: [] } })]);
  const prs = {
    open: [],
    merged: [
      {
        number: 3467,
        branch: "feat/x",
        mergedAt: new Date(NOW - 3 * HOUR).toISOString(),
        base: "master",
      },
    ],
  };
  const a = find(run({ state, prs }), "status-behind-merge:525");
  assert.equal(a.severity, "warn");
  assert.equal(a.suggest, "rf status 525 shipping");
  assert.match(a.message, /PR #3467 merged 3h ago but item is building/);
  const old = { open: [], merged: [{ ...prs.merged[0], mergedAt: ago(30 * HOUR) }] };
  assert.equal(find(run({ state, prs: old }), "status-behind-merge:525").severity, "error");
});

const ago = (ms) => new Date(NOW - ms).toISOString();
const mergedPr = (number, ms) => ({ number, branch: "b", mergedAt: ago(ms), base: "master" });

test("W-3585 merged-not-live: 24 h at shipping after the last merge asks, also for a parent whose child nobody started", () => {
  const links = { prs: [3467], branches: [], urls: [] };
  const at = (h, over = {}) =>
    item("525", {
      status: "shipping",
      links,
      history: [{ ts: NOW - h * HOUR, kind: "status", actor: "auto-status", status: "shipping" }],
      ...over,
    });
  const alarm = (items, prs = {}) =>
    find(
      run({ state: mkState(items), prs: { open: [], merged: [], ...prs } }),
      "merged-not-live:525",
    );
  const a = alarm([at(25)]); // its PR is long out of the polled window
  assert.match(a.message, /merged, not said live: #3467, at shipping for 25h$/);
  assert.match(a.suggest, /rf status 525 live/);
  assert.equal(alarm([at(23)]), undefined);
  assert.equal(alarm([at(25)], { merged: [mergedPr(3467, 2 * HOUR)] }), undefined, "merged since");
  assert.equal(
    alarm([at(25)], { open: [{ number: 3467, branch: "b" }] }),
    undefined,
    "one is open",
  );
  assert.equal(alarm([at(25, { status: "live" })]), undefined);
  const child = (status) => item("526", { parent: "525", status });
  assert.match(alarm([at(25), child("planned")]).message, /open child: 526/);
  assert.equal(alarm([at(25), child("building")]), undefined);
});

test("status-behind-merge: 2h grace, ready/shipping never fire, open sibling PR silences", () => {
  const link = (prs) => ({ prs, branches: [], urls: [] });
  const at = (ms, over = {}, linked = [9]) =>
    find(
      run({
        state: mkState([item("7", { links: link(linked), ...over })]),
        prs: { open: [{ number: 10, branch: "x" }], merged: [mergedPr(9, ms)] },
      }),
      "status-behind-merge:7",
    );
  assert.equal(at(HOUR), undefined); // merged 1h ago: lane still has time to record it
  assert.equal(at(3 * HOUR).severity, "warn");
  assert.equal(at(30 * HOUR).severity, "error");
  for (const status of ["ready", "shipping"]) assert.equal(at(30 * HOUR, { status }), undefined);
  assert.equal(at(30 * HOUR, {}, [9, 10]), undefined); // a linked PR is still open
});

test("status-behind-merge: via prEvents; negatives (done, non-master base)", () => {
  const prs = {
    open: [],
    merged: [
      { number: 9, branch: "b", mergedAt: new Date(NOW - 3 * HOUR).toISOString(), base: "master" },
    ],
  };
  const viaEvent = mkState([item("7")], {
    prEvents: [{ ts: 1, number: 9, action: "create", item: "7" }],
  });
  assert.ok(find(run({ state: viaEvent, prs }), "status-behind-merge:7"));
  for (const status of ["live", "verified"]) {
    const s = mkState([item("7", { status, links: { prs: [9], branches: [], urls: [] } })]);
    assert.equal(find(run({ state: s, prs }), "status-behind-merge:7"), undefined, status);
  }
  const s = mkState([item("7", { links: { prs: [9], branches: [], urls: [] } })]);
  const other = { open: [], merged: [{ ...prs.merged[0], base: "train/x" }] };
  assert.equal(find(run({ state: s, prs: other }), "status-behind-merge:7"), undefined);
});

test("untracked-pr: warn when nothing links it; tracked by link, branch link, or branch id", () => {
  const pr = { number: 3500, title: "t", branch: "feat/orphan", draft: false };
  const a = find(run({ prs: { open: [pr], merged: [] } }), "untracked-pr:3500");
  assert.equal(a.severity, "warn");
  assert.equal(a.suggest, "rf event link <id> --pr 3500");
  const byPr = mkState([item("1", { links: { prs: [3500], branches: [], urls: [] } })]);
  assert.equal(
    find(run({ state: byPr, prs: { open: [pr], merged: [] } }), "untracked-pr:3500"),
    undefined,
  );
  const byBranch = mkState([
    item("1", { links: { prs: [], branches: ["feat/orphan"], urls: [] } }),
  ]);
  assert.equal(
    find(run({ state: byBranch, prs: { open: [pr], merged: [] } }), "untracked-pr:3500"),
    undefined,
  );
  const byName = { ...pr, branch: "fix/b230-dispatch" };
  assert.equal(find(run({ prs: { open: [byName], merged: [] } }), "untracked-pr:3500"), undefined);
  const byNumeric = { ...pr, branch: "feat/525-thing" };
  assert.equal(
    find(
      run({ state: mkState([item("525")]), prs: { open: [byNumeric], merged: [] } }),
      "untracked-pr:3500",
    ),
    undefined,
  );
});

test("untracked-branch: info within 48h without PR/item; negatives", () => {
  const b = { branch: "feat/loose", sha: "abc1234", date: new Date(NOW - 5 * HOUR).toISOString() };
  const a = find(run({ branches: [b] }), "untracked-branch:feat/loose");
  assert.equal(a.severity, "info");
  const old = { ...b, date: new Date(NOW - 49 * HOUR).toISOString() };
  assert.equal(find(run({ branches: [old] }), "untracked-branch:feat/loose"), undefined);
  assert.equal(
    find(run({ branches: [{ ...b, pr: 12 }] }), "untracked-branch:feat/loose"),
    undefined,
  );
  const withPr = { open: [{ number: 1, branch: "feat/loose" }], merged: [] };
  assert.equal(find(run({ branches: [b], prs: withPr }), "untracked-branch:feat/loose"), undefined);
  const linked = mkState([item("3", { links: { prs: [], branches: ["feat/loose"], urls: [] } })]);
  assert.equal(
    find(run({ branches: [b], state: linked }), "untracked-branch:feat/loose"),
    undefined,
  );
});

test("claim-conflict: error per conflicted item only", () => {
  const state = mkState([item("5", { claimConflict: ["pc-lane", "macmini"] }), item("6")]);
  const alarms = run({ state });
  assert.equal(find(alarms, "claim-conflict:5").severity, "error");
  assert.equal(find(alarms, "claim-conflict:6"), undefined);
});

test("lane-silent: warn only with claims and past the threshold", () => {
  const lanes = new Map([
    [
      "pc-lane",
      { id: "pc-lane", lastEventAt: NOW - 31 * MIN, lastEventKind: "note", claims: ["5"] },
    ],
    [
      "macmini",
      { id: "macmini", lastEventAt: NOW - 29 * MIN, lastEventKind: "note", claims: ["6"] },
    ],
    ["lead", { id: "lead", lastEventAt: NOW - 5 * HOUR, lastEventKind: "note", claims: [] }],
  ]);
  const alarms = run({ state: mkState([], { lanes }) });
  assert.equal(find(alarms, "lane-silent:pc-lane").severity, "warn");
  assert.equal(find(alarms, "lane-silent:macmini"), undefined);
  assert.equal(find(alarms, "lane-silent:lead"), undefined);
});

test("past-eta: warn when eta passed and not done; negatives", () => {
  const state = mkState([
    item("1", { eta: "10-18 ~04:00Z" }),
    item("2", { eta: "10-19 ~13:00Z" }),
    item("3", { eta: "10-10", status: "live" }),
    item("4", { eta: "after census" }),
  ]);
  const alarms = run({ state });
  assert.equal(find(alarms, "past-eta:1").severity, "warn");
  assert.equal(find(alarms, "past-eta:2"), undefined);
  assert.equal(find(alarms, "past-eta:3"), undefined);
  assert.equal(find(alarms, "past-eta:4"), undefined);
});

test("stale-source: severity by source, never-ok, ISO at, and fresh negative", () => {
  const sources = {
    specs: { ok: true, at: NOW - 100 * 1000, intervalSec: 30 },
    github: { ok: false, at: null, error: "gh: not logged in", intervalSec: 45 },
    railway: { ok: true, at: new Date(NOW - 400 * 1000).toISOString(), intervalSec: 120 },
    bugs: { ok: true, at: NOW - 100 * 1000, intervalSec: 120 },
  };
  const alarms = run({ sources });
  assert.equal(find(alarms, "stale-source:specs").severity, "error");
  const g = find(alarms, "stale-source:github");
  assert.equal(g.severity, "error");
  assert.match(g.message, /not logged in/);
  assert.equal(find(alarms, "stale-source:railway").severity, "warn");
  assert.equal(find(alarms, "stale-source:bugs"), undefined);
  // boundary: exactly interval x factor is not stale
  const edge = run({ sources: { specs: { ok: true, at: NOW - 90_000, intervalSec: 30 } } });
  assert.equal(find(edge, "stale-source:specs"), undefined);
});

test("anomaly: one error per anomaly, kind in message, ids disambiguated", () => {
  const state = mkState([], {
    anomalies: [
      { kind: "unknown-item", eventId: "pc-1", item: "999", detail: "no such item" },
      { kind: "invalid-event", eventId: "pc-2", item: null, detail: "bad json" },
      { kind: "unknown-item", eventId: "pc-3", item: "999", detail: "x" },
    ],
  });
  const alarms = run({ state });
  const a = find(alarms, "anomaly:999");
  assert.equal(a.severity, "error");
  assert.match(a.message, /unknown-item/);
  assert.ok(find(alarms, "anomaly:pc-2"));
  assert.ok(find(alarms, "anomaly:999#2"));
  assert.equal(alarms.filter((x) => x.kind === "anomaly").length, 3);
});

test("anomaly: claim-conflict anomalies are not re-reported; old ones are info", () => {
  const state = mkState([], {
    anomalies: [
      { kind: "claim-conflict", eventId: "pc-1", item: "5", detail: "x", ts: NOW - HOUR },
      { kind: "invalid-event", eventId: "pc-2", item: null, detail: "bad", ts: NOW - 30 * HOUR },
      { kind: "invalid-event", eventId: "pc-3", item: null, detail: "bad", ts: NOW - HOUR },
    ],
  });
  const alarms = run({ state });
  assert.equal(find(alarms, "anomaly:5"), undefined);
  assert.equal(find(alarms, "anomaly:pc-2").severity, "info");
  assert.match(find(alarms, "anomaly:pc-2").message, /^historical: /);
  assert.equal(find(alarms, "anomaly:pc-3").severity, "error");
});

test("sorted error, warn, info then id", () => {
  const fresh = { updatedAt: NOW - HOUR };
  const state = mkState(
    [item("2", { eta: "10-01", ...fresh }), item("1", { eta: "10-01", ...fresh })],
    { anomalies: [{ kind: "invalid-event", eventId: "pc-9", item: null, detail: "x" }] },
  );
  const b = { branch: "feat/z", sha: "abc1234", date: new Date(NOW - HOUR).toISOString() };
  const ids = run({ state, branches: [b] }).map((a) => a.id);
  assert.deepEqual(ids, ["anomaly:pc-9", "past-eta:1", "past-eta:2", "untracked-branch:feat/z"]);
});

test("linkItemFor maps number, branch, prEvents and branch ids", () => {
  const state = mkState(
    [item("525", { links: { prs: [3467], branches: ["feat/a"], urls: [] } }), item("9")],
    { prEvents: [{ ts: 1, number: 70, action: "create", item: "9" }] },
  );
  assert.equal(linkItemFor({ number: 3467 }, state), "525");
  assert.equal(linkItemFor({ branch: "feat/a" }, state), "525");
  assert.equal(linkItemFor({ number: 70 }, state), "9");
  assert.equal(linkItemFor({ branch: "fix/b12-x" }, state), "B12");
  assert.equal(linkItemFor({ number: 1, branch: "feat/none" }, state), null);
});

// ---- accuracy round: fix links, not citations ----
const fixLinksFor = (...a) => REC.fixLinksFor(...a);
const KNOWN = new Set(["525", "555", "556", "557", "7"]);

test("fixLinksFor: only text that names the item makes a fix link", () => {
  const f = (o) => fixLinksFor({ branch: null, title: "", body: "", ...o }, KNOWN);
  assert.deepEqual(f({ body: "Closes row 525" }), ["525"]);
  assert.deepEqual(f({ body: "Resolves rows 555/556" }), ["555", "556"]);
  assert.deepEqual(f({ body: "rows 555/556" }), []); // body counts only after a closing verb
  assert.deepEqual(f({ title: "rows 555/556" }), ["555", "556"]);
  assert.deepEqual(f({ title: "feat: totals (rows 555, 556 and 557)" }), ["555", "556", "557"]);
  assert.deepEqual(f({ body: "Fixes B1234" }), ["B1234"]);
  assert.deepEqual(f({ title: "fix(b230): dispatch" }), ["B230"]);
  assert.deepEqual(f({ branch: "fix/b12-and-525-thing" }), ["B12", "525"]);
  assert.deepEqual(f({ title: "Resolves row 7", body: "Fixes B9" }), ["7", "B9"]);
});

test('fixLinksFor: the house label "Register row N" in a body names the item with no closing verb', () => {
  const f = (o) => fixLinksFor({ branch: null, title: "", body: "", ...o }, KNOWN);
  assert.deepEqual(f({ body: "Register row 525" }), ["525"]);
  assert.deepEqual(f({ body: "Register rows 555/556 (W-1)" }), ["555", "556"]);
  assert.deepEqual(f({ body: "register row: 7" }), ["7"]);
  assert.deepEqual(f({ body: "Register row 9999" }), []); // unknown row
  assert.deepEqual(f({ body: "Supersedes parked row 525" }), []); // plain \"row N\" stays a background mention
});

test("fixLinksFor: real background sentences in a body are not fix links", () => {
  const f = (body) =>
    fixLinksFor({ branch: null, title: "", body }, new Set(["402", "527", "1232"]));
  assert.deepEqual(f("Supersedes parked row 402"), []);
  assert.deepEqual(f("B1 (row 527, HIGH)..."), []);
  assert.deepEqual(f("The W0 reds (B1232/B1233, B1234) are not in this PR"), []);
});

test("fixLinksFor: citations, bare numbers and unknown rows are not fix links", () => {
  const f = (o) => fixLinksFor({ branch: null, title: "", body: "", ...o }, KNOWN);
  assert.deepEqual(f({ body: "follow-ups of #3202" }), []);
  assert.deepEqual(f({ body: "Closes #3202" }), []);
  assert.deepEqual(f({ body: "Fixes 525" }), []); // numeric only after "row"
  assert.deepEqual(f({ body: "525 is the order screen" }), []);
  assert.deepEqual(f({ body: "see row 9999 of the table" }), []); // not a known item
  assert.deepEqual(f({ title: "b2b invoices and ab12 hashes b1234567" }), []);
  assert.deepEqual(f({ branch: "feat/2026-10-19-x" }), []);
  assert.deepEqual(f({}), []);
  assert.deepEqual(fixLinksFor({ title: null, body: null }, KNOWN), []);
});

test("linkItemFor: a PR title or body that names the item links it", () => {
  const state = mkState([item("525"), item("555")]);
  assert.equal(linkItemFor({ number: 1, branch: "feat/x", body: "Closes row 525" }, state), "525");
  assert.equal(linkItemFor({ number: 1, branch: "feat/x", title: "rows 555/556" }, state), "555");
  const cite = { number: 1, branch: "feat/x", body: "follow-ups of #3202" };
  assert.equal(linkItemFor(cite, state), null);
  assert.equal(linkItemFor({ number: 1, title: "Fixes B77" }, state), "B77");
});

test("status-behind-merge: a register-cited PR (refPrs) never fires", () => {
  const state = mkState([item("525", { refPrs: [3466] })]);
  const prs = { open: [], merged: [mergedPr(3466, 30 * HOUR)] };
  assert.equal(find(run({ state, prs }), "status-behind-merge:525"), undefined);
});

test("status-behind-merge: a merged PR whose body or title names the item fires", () => {
  const state = mkState([item("525"), item("556"), item("7")]);
  const prs = {
    open: [],
    merged: [
      { ...mergedPr(3500, 3 * HOUR), body: "Closes row 525" },
      { ...mergedPr(3501, 3 * HOUR), title: "feat: rows 555/556" },
      { ...mergedPr(3502, 3 * HOUR), body: "follow-ups of #3202; related to row 7" },
    ],
  };
  const alarms = run({ state, prs });
  assert.match(find(alarms, "status-behind-merge:525").message, /PR #3500/);
  assert.match(find(alarms, "status-behind-merge:556").message, /PR #3501/);
  assert.equal(find(alarms, "status-behind-merge:7"), undefined); // a plain body mention is background
});

test("status-behind-merge: an open PR that names the item silences it", () => {
  const state = mkState([item("525", { links: { prs: [9], branches: [], urls: [] } })]);
  const prs = {
    open: [{ number: 10, branch: "feat/y", title: "more work", body: "Closes row 525" }],
    merged: [mergedPr(9, 30 * HOUR)],
  };
  assert.equal(find(run({ state, prs }), "status-behind-merge:525"), undefined);
});

test("register rows citing a merged PR as background raise no status-behind-merge alarm", () => {
  const registerNew = {
    v: 1,
    id: "pc-1790000000000-aaaa",
    ts: "2026-10-01T00:00:00.000Z",
    machine: "pc",
    actor: "backfill",
    lane: null,
    kind: "item.new",
    item: "525",
    data: {
      title: "Order screen",
      type: "feature",
      status: "building",
      source: "register",
      gate: "B1 live (#3466); verify the rest",
      links: { prs: [3466], branches: [], urls: [] },
    },
  };
  const state = fold([registerNew]);
  const prs = { open: [], merged: [mergedPr(3466, 30 * HOUR)] };
  assert.equal(find(run({ state, prs }), "status-behind-merge:525"), undefined);
  assert.deepEqual(state.items.get("525").refPrs, [3466]);
});

// ---- building-stale ----
test("building-stale: building/review with no activity for 48h warns; any activity silences", () => {
  const stale = (over, extra = {}) =>
    find(
      run({ state: mkState([item("5", { updatedAt: NOW - 50 * HOUR, ...over })]), ...extra }),
      "building-stale:5",
    );
  const a = stale({});
  assert.equal(a.severity, "warn");
  assert.match(a.message, /Item 5 is building but nothing has moved for 2d/);
  assert.ok(stale({ status: "review" }));
  assert.equal(stale({ updatedAt: NOW - 47 * HOUR }), undefined);
  for (const status of ["planned", "spec", "ready", "shipping", "live", "parked"])
    assert.equal(stale({ status }), undefined, status);
  // a recent commit on a linked branch counts as activity (by link, by branch item, by name)
  const recent = new Date(NOW - 5 * HOUR).toISOString();
  const old = new Date(NOW - 100 * HOUR).toISOString();
  const linked = { links: { prs: [], branches: ["feat/x"], urls: [] } };
  assert.equal(stale(linked, { branches: [{ branch: "feat/x", date: recent }] }), undefined);
  assert.equal(stale({}, { branches: [{ branch: "feat/y", item: "5", date: recent }] }), undefined);
  assert.ok(stale(linked, { branches: [{ branch: "feat/x", date: old }] }));
  assert.ok(stale({}, { branches: [{ branch: "feat/other", date: recent }] }));
  const byName = run({
    state: mkState([item("B5", { updatedAt: NOW - 50 * HOUR })]),
    branches: [{ branch: "fix/b5-x", date: recent }],
  });
  assert.equal(find(byName, "building-stale:B5"), undefined);
});

test("building-stale: a blocked item is idle on purpose", () => {
  const blocked = { by: "waiting on acme", unblocker: null, at: NOW - 60 * HOUR };
  const state = mkState([item("5", { updatedAt: NOW - 60 * HOUR, blocked })]);
  assert.equal(find(run({ state }), "building-stale:5"), undefined);
});

// ---- bug alarms ----
const bug = (id, over = {}) => ({
  id,
  title: `Bug ${id}`,
  severity: "high",
  state: "queued",
  ledgerState: "queued",
  fix: "none",
  filedAt: NOW - 100 * HOUR,
  pending: false,
  items: [],
  ...over,
});

test("bug-fixed-still-open: a merged PR names an open bug; warn, error after 24h", () => {
  const bugs = [bug("B12"), bug("B13")];
  const mk = (ms, over = {}) => ({
    open: [],
    merged: [{ ...mergedPr(3600, ms), title: "fix(b12): dispatch", ...over }],
  });
  const a = find(run({ bugs, prs: mk(3 * HOUR) }), "bug-fixed-still-open:B12");
  assert.equal(a.severity, "warn");
  assert.equal(a.item, "B12");
  assert.equal(a.pr, 3600);
  assert.match(a.message, /PR #3600 merged 3h ago names B12 but the registry still says queued/);
  const old = find(run({ bugs, prs: mk(30 * HOUR) }), "bug-fixed-still-open:B12");
  assert.equal(old.severity, "error");
  assert.equal(find(run({ bugs, prs: mk(3 * HOUR) }), "bug-fixed-still-open:B13"), undefined);
  // body naming works too; a train-bound merge, a closed bug and a pending bug do not
  const body = { open: [], merged: [{ ...mergedPr(3601, HOUR), body: "Fixes B13" }] };
  assert.ok(find(run({ bugs, prs: body }), "bug-fixed-still-open:B13"));
  const train = mk(3 * HOUR, { base: "train/r1" });
  assert.equal(find(run({ bugs, prs: train }), "bug-fixed-still-open:B12"), undefined);
  const closed = [bug("B12", { ledgerState: "done", state: "queued" })];
  const fixedOf = (b) => find(run({ bugs: b, prs: mk(3 * HOUR) }), "bug-fixed-still-open:B12");
  assert.equal(fixedOf(closed), undefined);
  const pending = [bug("B12", { pending: true })];
  assert.equal(fixedOf(pending), undefined);
});

test("bug-fixed-still-open: the PR that filed the bug is not its fix", () => {
  const bugs = [bug("B12", { filedAt: NOW - 3 * HOUR })];
  const filing = { open: [], merged: [{ ...mergedPr(3600, 3 * HOUR), title: "chore: file B12" }] };
  assert.equal(find(run({ bugs, prs: filing }), "bug-fixed-still-open:B12"), undefined);
  const later = { open: [], merged: [{ ...mergedPr(3601, HOUR), title: "fix B12" }] };
  assert.ok(find(run({ bugs, prs: later }), "bug-fixed-still-open:B12"));
});

test("bug-unowned: critical/high, no claim, no branch, no PR, filed over 4h ago", () => {
  const un = (b, extra = {}) => find(run({ bugs: [b], ...extra }), `bug-unowned:${b.id}`);
  const a = un(bug("B20", { severity: "critical" }));
  assert.equal(a.severity, "warn");
  assert.equal(a.item, "B20");
  assert.match(a.message, /B20 \(critical\) has no owner, branch or PR/);
  // older than 7 days (or undated): no per-bug alarm, aggregated instead
  assert.equal(un(bug("B20", { filedAt: null })), undefined);
  assert.equal(un(bug("B20", { filedAt: NOW - 8 * 24 * HOUR })), undefined);
  assert.ok(un(bug("B20", { filedAt: NOW - 6 * 24 * HOUR })));
  assert.ok(un(bug("B20", { filedAt: NOW - 30 * 24 * HOUR, ledgerState: "reopened" })));
  assert.equal(un(bug("B20", { filedAt: NOW - 3 * HOUR })), undefined);
  assert.equal(un(bug("B20", { severity: "medium" })), undefined);
  assert.equal(un(bug("B20", { severity: "low" })), undefined);
  assert.equal(un(bug("B20", { fix: "pr-open" })), undefined);
  assert.equal(un(bug("B20", { fix: { state: "branch", branch: "fix/b20" } })), undefined);
  assert.equal(un(bug("B20", { pending: true })), undefined);
  assert.equal(un(bug("B20", { ledgerState: "in-flight" })), undefined);
  assert.equal(un(bug("B20", { ledgerState: "done" })), undefined);
  // claimed (by the bug's own item or a register item naming it)
  const claimed = mkState([item("B20", { claimedBy: "pc-lane" })]);
  assert.equal(un(bug("B20"), { state: claimed }), undefined);
  const viaItem = mkState([item("525", { claimedBy: "pc-lane" })]);
  assert.equal(un(bug("B20", { items: ["525"] }), { state: viaItem }), undefined);
  // a branch or open PR that names it counts even when the bug carries no fix state
  const b = { branch: "fix/b20-thing", date: new Date(NOW - HOUR).toISOString() };
  assert.equal(un(bug("B20", { fix: undefined }), { branches: [b] }), undefined);
  const pr = { open: [{ number: 5, branch: "x", title: "fix B20" }], merged: [] };
  assert.equal(un(bug("B20", { fix: undefined }), { prs: pr }), undefined);
  assert.ok(un(bug("B20", { fix: undefined })));
});

test("bug-no-registry: a B-id in an open PR or recent branch with no registry file", () => {
  const ids = ["B1", "B2"];
  const prs = {
    open: [
      { number: 5, branch: "feat/x", title: "fix B999 dispatch", body: "" },
      { number: 6, branch: "fix/b2-thing", title: "ok", body: "" },
    ],
    merged: [],
  };
  const branches = [
    { branch: "fix/b888-y", date: new Date(NOW - 2 * HOUR).toISOString() },
    { branch: "fix/b777-old", date: new Date(NOW - 20 * 24 * HOUR).toISOString() },
  ];
  const alarms = run({ prs, branches, bugIds: ids });
  const a = find(alarms, "bug-no-registry:B999");
  assert.equal(a.severity, "warn");
  assert.equal(a.pr, 5);
  assert.match(a.message, /B999/);
  assert.ok(find(alarms, "bug-no-registry:B888"));
  assert.equal(find(alarms, "bug-no-registry:B2"), undefined);
  assert.equal(find(alarms, "bug-no-registry:B777"), undefined);
  // a pending bug (filed on a branch) is known; with no registry list loaded nothing fires
  const pend = run({ prs, branches, bugIds: ids, bugs: [bug("B999", { pending: true })] });
  assert.equal(find(pend, "bug-no-registry:B999"), undefined);
  assert.equal(find(run({ prs, branches }), "bug-no-registry:B999"), undefined);
});

test("bug-unowned-backlog: ONE summary alarm with every B-id; claims and branches drop out", () => {
  const old = NOW - 20 * 24 * HOUR;
  const bugs = [
    bug("B30", { severity: "high", domain: "orders", filedAt: old }),
    bug("B31", { severity: "high", domain: "orders", filedAt: null }),
    bug("B32", { severity: "critical", domain: "orders", filedAt: old }),
    bug("B33", { severity: "high", domain: "nope", filedAt: old }),
    bug("B34", { severity: "medium", domain: "orders", filedAt: old }),
    bug("B35", { severity: "high", domain: "orders", filedAt: NOW - 5 * 24 * HOUR }),
  ];
  const alarms = run({ bugs });
  const all = alarms.filter((a) => a.kind === "bug-unowned-backlog");
  assert.equal(all.length, 1);
  const a = find(alarms, "bug-unowned-backlog:all");
  assert.equal(a.severity, "warn");
  assert.deepEqual(a.items, ["B30", "B31", "B32", "B33"]);
  assert.match(a.message, /^4 unowned bugs \(1 critical, 3 high\) have no owner/);
  assert.equal(find(alarms, "bug-unowned:B30"), undefined);
  assert.ok(find(alarms, "bug-unowned:B35")); // within 7 days -> per-bug
  // drop-out: a claim and a branch remove bugs from the count
  const claimed = mkState([item("B30", { claimedBy: "pc-lane" })]);
  const br = [{ branch: "fix/b31-x", date: new Date(NOW - HOUR).toISOString() }];
  assert.deepEqual(
    find(run({ bugs, state: claimed, branches: br }), "bug-unowned-backlog:all").items,
    ["B32", "B33"],
  );
});

test("bug-unowned-backlog: masked security bugs join the same single summary", () => {
  const old = NOW - 30 * 24 * HOUR;
  const bugs = [
    bug("B901", { severity: "high", sensitive: true, area: null, domain: null, filedAt: old }),
    bug("B903", { severity: "high", area: null, domain: null, filedAt: old }),
  ];
  const alarms = run({ bugs });
  assert.equal(alarms.filter((a) => a.kind === "bug-unowned-backlog").length, 1);
  assert.deepEqual(find(alarms, "bug-unowned-backlog:all").items, ["B901", "B903"]);
});

// ---- D4: PR -> item linking + merged-PR-without-item alarm ----
test("D4 linkItemFor: row NNN in title or body, branch rNNN / rowNNN / row-NNN, trailers", () => {
  const state = mkState([item("688"), item("704"), item("1234")]);
  const L = (o) => linkItemFor(o, state);
  assert.equal(L({ title: "feat: unit picker (Row 688)" }), "688");
  assert.equal(L({ title: "x", body: "Background.\nrow 704 was the driver" }), "704");
  assert.equal(L({ title: "x", body: "Covers rows 688/704" }), "688");
  assert.equal(L({ title: "x", body: "Summary\n\nRow: 704\n" }), "704");
  assert.equal(L({ title: "x", body: "Item: 688" }), "688");
  assert.equal(L({ branch: "fix/r704-picker" }), "704");
  assert.equal(L({ branch: "fix/row-688-y" }), "688");
  assert.equal(L({ branch: "feat/row688" }), "688");
  // never inside other words / versions / unknown ids / bare numbers
  assert.equal(L({ branch: "fix/arrow704-x" }), null);
  assert.equal(L({ branch: "chore/bump-v1.r704.0" }), null);
  assert.equal(L({ branch: "fix/r999-x" }), null);
  assert.equal(L({ title: "x", body: "arrow 704 and Row: 999" }), null);
  assert.equal(L({ title: "Closes #1234" }), null);
});

test("D4 untracked-merged-pr: warn for a recent merged PR with no item; linked/old are silent", () => {
  const state = mkState([item("688")]);
  const m = (number, ms, over = {}) => ({
    number,
    title: "chore: stuff",
    branch: "chore/stuff",
    mergedAt: ago(ms),
    base: "master",
    ...over,
  });
  const alarms = run({
    state,
    prs: {
      open: [],
      merged: [
        m(1, 2 * HOUR),
        m(2, 3 * HOUR, { branch: "fix/r688-x" }),
        m(3, 3 * HOUR, { body: "Row: 688" }),
        m(4, 9 * 24 * HOUR),
      ],
    },
  });
  const a = find(alarms, "untracked-merged-pr:1");
  assert.equal(a.severity, "warn");
  assert.match(a.message, /^merged PR #1 has no work item/);
  assert.equal(a.pr, 1);
  for (const n of [2, 3, 4]) assert.equal(find(alarms, `untracked-merged-pr:${n}`), undefined, n);
});

// ---- H3: merge-commit trains ----
const memberPr = (number, base, ms, over = {}) => ({
  number,
  branch: `fix/m${number}`,
  title: "fix B9001",
  base,
  mergedAt: ago(ms),
  ...over,
});
const trainPr = (number, head, ms) => ({
  number,
  branch: head,
  title: `Merge ${head}`,
  base: "master",
  mergedAt: ago(ms),
});

test("H3 train: a member PR merged into a train that landed on master counts, via the train PR", () => {
  const bugs = [bug("B9001")];
  const prs = {
    open: [],
    merged: [memberPr(9001, "train/x", 30 * HOUR), trainPr(9002, "train/x", 3 * HOUR)],
  };
  const a = find(run({ bugs, prs }), "bug-fixed-still-open:B9001");
  assert.ok(a, "bug-fixed-still-open fires for a train-landed fix");
  assert.equal(a.severity, "warn"); // the train merged 3h ago, not the member's 30h
  assert.equal(a.pr, 9001);
  assert.match(a.message, /train PR #9002/);
  // the train has not merged: the member is still in flight
  const open = {
    open: [],
    merged: [memberPr(9001, "train/x", 30 * HOUR)],
  };
  assert.equal(find(run({ bugs, prs: open }), "bug-fixed-still-open:B9001"), undefined);
  // a train branch that merged BEFORE the member PR (a reused name) does not count
  const reused = {
    open: [],
    merged: [memberPr(9001, "train/x", HOUR), trainPr(9002, "train/x", 5 * HOUR)],
  };
  assert.equal(find(run({ bugs, prs: reused }), "bug-fixed-still-open:B9001"), undefined);
});

test("H3 train: status-behind-merge fires for an item whose PR landed through a train", () => {
  const state = mkState([item("525", { links: { prs: [9001], branches: [], urls: [] } })]);
  const prs = {
    open: [],
    merged: [
      memberPr(9001, "train/x", 30 * HOUR, { title: "x" }),
      trainPr(9002, "train/x", 3 * HOUR),
    ],
  };
  const a = find(run({ state, prs }), "status-behind-merge:525");
  assert.ok(a);
  assert.equal(a.severity, "warn");
  assert.match(a.message, /train PR #9002/);
  // still not landed: nothing fires
  const none = { open: [], merged: [memberPr(9001, "train/x", 30 * HOUR, { title: "x" })] };
  assert.equal(find(run({ state, prs: none }), "status-behind-merge:525"), undefined);
});

test("H3 lane-silent uses the lane's activity (commits, handoffs), not just the last event", () => {
  const lanes = new Map([
    [
      "pc-lane",
      { id: "pc-lane", lastEventAt: NOW - 5 * HOUR, lastEventKind: "note", claims: ["5"] },
    ],
    ["macmini", { id: "macmini", lastEventAt: null, lastEventKind: null, claims: ["6"] }],
  ]);
  const laneActivity = new Map([
    ["pc-lane", NOW - 10 * MIN],
    ["macmini", NOW - 20 * MIN],
  ]);
  const alarms = run({ state: mkState([], { lanes }), laneActivity });
  assert.equal(find(alarms, "lane-silent:pc-lane"), undefined);
  assert.equal(find(alarms, "lane-silent:macmini"), undefined);
  // no activity map: fall back to the last event
  const fallback = run({ state: mkState([], { lanes }) });
  assert.ok(find(fallback, "lane-silent:pc-lane"));
});

test("register-duplicate-rows: an error alarm names the repeated ids; none for a clean register", () => {
  const a = find(
    run({ register: { duplicateIds: ["614", "620"], rowIds: ["614", "620", "700"] } }),
    "register-duplicate-rows:register",
  );
  assert.equal(a.severity, "error");
  assert.equal(
    a.message,
    "The register has duplicate row ids (614, 620); the monitor ignores register changes until it is repaired",
  );
  assert.equal(a.source, "register");
  assert.deepEqual(run({ register: { duplicateIds: [], rowIds: ["614"] } }), []);
  assert.deepEqual(run({ register: { duplicateIds: [], rowIds: null } }), []);
});

test("register-id-collision: only for a non-legacy monitor item sharing a register row number", () => {
  const state = mkState([
    item("R2", { type: "release" }), // a lane's own item: a real collision
    item("614", { source: "owner-queue" }), // legacy numeric squatter: sync renames it, no alarm
    item("700", { source: "register", registerFields: { title: "x" } }), // the register's own row
  ]);
  const alarms = run({
    state,
    register: { duplicateIds: [], rowIds: ["R2", "614", "700", "800"] },
  });
  const a = find(alarms, "register-id-collision:R2");
  assert.equal(a.severity, "error");
  assert.equal(a.message, "Register row R2 and a monitor item share the number; nothing merged");
  assert.equal(a.item, "R2");
  assert.equal(alarms.filter((x) => x.kind === "register-id-collision").length, 1);
});

// =====================================================================================
// Accuracy round 2 (X1): unknown status words and incident freshness
// =====================================================================================
test("X1 unknown-status: an item whose register word the monitor does not know raises an info alarm", () => {
  const state = mkState([
    item("530", { status: "planned", statusText: "triaged (needs info)" }),
    item("531", { status: "planned" }),
  ]);
  const alarms = run({ state });
  const a = find(alarms, "unknown-status:530");
  assert.equal(a.severity, "info");
  assert.equal(a.item, "530");
  assert.equal(a.message, "Row 530 has status 'triaged (needs info)' the monitor does not know");
  assert.equal(find(alarms, "unknown-status:531"), undefined);
});

const inc = (over = {}) => ({
  id: "INC-1015a",
  title: "Acme billing stuck",
  status: "open",
  date: "2026-10-15",
  changedAt: ago(2 * 24 * HOUR),
  ...over,
});

test("X1 incident-stale: unknown status, or open and unchanged for more than 7 days, warns", () => {
  const stale = find(
    run({ incidents: [inc({ changedAt: ago(9 * 24 * HOUR) })] }),
    "incident-stale:INC-1015a",
  );
  assert.equal(stale.severity, "warn");
  assert.equal(
    stale.message,
    "Incident 'Acme billing stuck' has no status update for 9 days; set its **Status:** line",
  );
  assert.ok(find(run({ incidents: [inc({ status: "unknown" })] }), "incident-stale:INC-1015a"));
  // fresh open, mitigated, unverified, closed: no alarm
  for (const status of ["open", "mitigated", "suspected", "closed", "resolved"]) {
    const over = status === "open" ? {} : { status, changedAt: ago(30 * 24 * HOUR) };
    assert.equal(
      find(run({ incidents: [inc(over)] }), "incident-stale:INC-1015a"),
      undefined,
      status,
    );
  }
  assert.equal(REC.INCIDENT_FRESH_DAYS, 7);
});

test("X1 unknown-status: no alarm once the item has moved past planned or is done", () => {
  const state = mkState([
    item("540", { status: "building", statusText: "triaged (needs info)" }),
    item("541", { status: "verified", statusText: "triaged (needs info)" }),
    item("542", { status: "planned", statusText: "triaged (needs info)" }),
  ]);
  const alarms = run({ state });
  assert.equal(find(alarms, "unknown-status:540"), undefined, "building: settled");
  assert.equal(find(alarms, "unknown-status:541"), undefined, "done: settled");
  assert.ok(find(alarms, "unknown-status:542"), "still planned: alarm stays");
});

// ---- items-stale ----
test("items-stale: only pending register changes older than 15 min raise it; other events never hide it", () => {
  const stale = (over) =>
    find(
      run({ register: { changedAt: NOW - 16 * 60_000, pending: 1, ...over } }),
      "items-stale:register",
    );
  // 1 pending change + 16 min: a warning naming the count and the age in words
  const a = stale({});
  assert.equal(a.severity, "warn");
  assert.match(
    a.message,
    /^Work items are behind the register: 1 change from 16 minutes ago has not reached the board/,
  );
  // register changed, 0 pending changes (notes, formatting): no alarm, however old
  assert.equal(stale({ pending: 0, changedAt: NOW - 72 * HOUR }), undefined);
  // pending but within the 15-minute grace: nothing yet
  assert.equal(stale({ changedAt: NOW - 14 * 60_000 }), undefined);
  // a day behind: an error, plural wording
  const b = stale({ pending: 3, changedAt: NOW - 48 * HOUR });
  assert.equal(b.severity, "error");
  assert.match(b.message, /3 changes from 2 days ago have not reached the board/);
  // no register time or no dry-run count (generated mode, a read failure): nothing
  assert.equal(stale({ changedAt: null }), undefined);
  assert.equal(stale({ pending: null }), undefined);
});

test("agoWords: minutes, hours and days in words", () => {
  assert.equal(REC.agoWords(60_000), "1 minute");
  assert.equal(REC.agoWords(5 * 60_000), "5 minutes");
  assert.equal(REC.agoWords(3 * HOUR), "3 hours");
  assert.equal(REC.agoWords(72 * HOUR), "3 days");
});

test("untracked-merged-pr skips train, docs, dependabot and bookkeeping branches", () => {
  const mk = (number, branch, title = "chore: x") => ({
    number,
    branch,
    title,
    mergedAt: new Date(NOW - HOUR).toISOString(),
    base: "master",
  });
  const merged = [
    mk(1, "train/r9"),
    mk(2, "docs/notes"),
    mk(3, "dependabot/npm/x"),
    mk(4, "chore/bookkeeping-1"),
    mk(5, "docs/bookkeeping-2"),
    mk(6, "chore/other", "docs: bookkeeping for #12"),
    mk(7, "chore/real"),
  ];
  const got = run({ prs: { open: [], merged } })
    .filter((a) => a.kind === "untracked-merged-pr")
    .map((a) => a.pr);
  assert.deepEqual(got, [7]);
});

test("unknown-lane: one warn per lane id not in config, for open items and silent-session lanes", () => {
  const config = { ...DEFAULT_CONFIG, lanes: [{ id: "lead" }, { id: "macmini" }] };
  const state = mkState(
    [
      item("5", { lane: "pc-lane" }),
      item("6", { claimedBy: "pc-lane" }),
      item("7", { lane: "ghost", claimedBy: "lead" }),
      item("8", { lane: "pc-lane", status: "verified" }),
      item("9", { lane: "macmini" }),
      item("10", { lane: "lead", claimedBy: "macmini" }),
    ],
    {
      lanes: new Map([
        [
          "old-box",
          { id: "old-box", lastEventAt: NOW - HOUR, lastEventKind: "heartbeat", claims: [] },
        ],
        ["lead", { id: "lead", lastEventAt: NOW - HOUR, lastEventKind: "heartbeat", claims: [] }],
      ]),
    },
  );
  const alarms = run({ state, config }).filter((a) => a.kind === "unknown-lane");
  assert.deepEqual(alarms.map((a) => a.id).sort(), [
    "unknown-lane:ghost",
    "unknown-lane:old-box",
    "unknown-lane:pc-lane",
  ]);
  const pc = find(alarms, "unknown-lane:pc-lane");
  assert.equal(pc.severity, "warn");
  assert.equal(pc.lane, "pc-lane");
  assert.match(pc.message, /pc-lane/);
  assert.match(pc.message, /2 open item/);
  assert.match(pc.message, /5/);
  assert.doesNotMatch(pc.message, /\b8\b/); // done item ignored
  assert.match(pc.suggest, /rf item edit 5 --lane <known lane>/);
  assert.match(pc.suggest, /ops\/config\.json/);
  assert.match(find(alarms, "unknown-lane:old-box").message, /heartbeats\/events/);
});

test("unknown-lane: message names at most three item ids", () => {
  const config = { ...DEFAULT_CONFIG, lanes: [{ id: "lead" }] };
  const state = mkState(["1", "2", "3", "4", "5"].map((i) => item(i, { lane: "zz" })));
  const a = find(run({ state, config }), "unknown-lane:zz");
  assert.match(a.message, /5 open item/);
  assert.match(a.message, /1, 2, 3/);
  assert.doesNotMatch(a.message, /\b4\b/);
});

test("unknown-lane: items on known lanes and done items raise nothing", () => {
  const config = { ...DEFAULT_CONFIG, lanes: [{ id: "lead" }, { id: "macmini" }] };
  const state = mkState([
    item("1", { lane: "lead" }),
    item("2", { claimedBy: "macmini" }),
    item("3", { lane: "gone", status: "verified" }),
    item("4"),
  ]);
  const alarms = run({ state, config }).filter((a) => a.kind === "unknown-lane");
  assert.deepEqual(alarms, []);
});

test("unknown-lane: the lanes arm is bounded to 7 days; open items are not", () => {
  const config = { ...DEFAULT_CONFIG, lanes: [{ id: "lead" }] };
  const L = (id, at, kind = "note") => [
    id,
    { id, lastEventAt: at, lastEventKind: kind, claims: [] },
  ];
  const state = mkState([item("5", { claimedBy: "ancient" })], {
    lanes: new Map([
      L("old-only", NOW - 8 * 24 * HOUR),
      L("fresh", NOW - 24 * HOUR, "heartbeat"),
      L("ancient", NOW - 90 * 24 * HOUR),
    ]),
  });
  const ids = run({ state, config })
    .filter((a) => a.kind === "unknown-lane")
    .map((a) => a.id)
    .sort();
  assert.deepEqual(ids, ["unknown-lane:ancient", "unknown-lane:fresh"]);
});

test("unknown-lane: aliased lane ids resolve to their target and raise nothing", async () => {
  const { DEFAULT_CONFIG: LIVE } = await import("../lib/config.mjs");
  const state = mkState([
    item("1", { lane: "pc-lane" }),
    item("2", { claimedBy: "coordinator" }),
    item("3", { lane: "ops-monitor" }),
    item("4", { lane: "ghost" }),
  ]);
  const ids = run({ state, config: LIVE })
    .filter((a) => a.kind === "unknown-lane")
    .map((a) => a.id);
  assert.deepEqual(ids, ["unknown-lane:ghost"]);
});

test("blocker-cleared: an open unclaimed item whose blockers landed warns, naming them", () => {
  const state = mkState([
    item("W-1", { status: "live" }),
    item("W-2", { status: "planned", blockedBy: ["W-1"], title: "Next piece" }),
    item("W-3", { status: "planned", blockedBy: ["W-1"], claimedBy: "pc-lane" }),
    item("W-4", { status: "planned", blockedBy: ["W-5"] }),
    item("W-5", { status: "building" }),
  ]);
  const alarms = run({ state });
  const a = find(alarms, "blocker-cleared:W-2");
  assert.equal(a.severity, "warn");
  assert.equal(a.item, "W-2");
  assert.equal(a.message, "W-2 can start: W-1 is live and nobody has claimed it");
  assert.equal(find(alarms, "blocker-cleared:W-3"), undefined, "claimed");
  assert.equal(find(alarms, "blocker-cleared:W-4"), undefined, "blocker still building");
});

test("W-1939: code-map-auto PRs and branches never alarm; other docs/* branches still do", () => {
  const prBranch = "docs/code-map-auto-2026-12-11";
  const pr = { number: 3600, title: "docs: map", branch: prBranch, draft: false };
  assert.equal(
    find(run({ prs: { open: [pr], merged: [] } }), "untracked-pr:3600"),
    undefined,
    "auto-map PR",
  );
  const fresh = new Date(NOW - 5 * HOUR).toISOString();
  const auto = { branch: "docs/code-map-auto-x", sha: "abc1234", date: fresh };
  assert.equal(
    find(run({ branches: [auto] }), "untracked-branch:docs/code-map-auto-x"),
    undefined,
    "auto-map branch",
  );
  const other = { branch: "docs/other", sha: "abc1234", date: fresh };
  assert.ok(find(run({ branches: [other] }), "untracked-branch:docs/other"), "control branch");
  assert.equal(REC.isAutoMapBranch("docs/code-map-auto-1"), true);
  assert.equal(REC.isAutoMapBranch("docs/other"), false);
  assert.equal(REC.isAutoMapBranch(null), false);
});
