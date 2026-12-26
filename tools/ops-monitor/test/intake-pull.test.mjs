// W-1508 PR-H: `rf triage pull`. Tester reports waiting in the Ops service's inbox become triage
// drafts in the specs store, written by the PC under the specs lock; the service never writes git.
// No real network: the Ops service is a fake fetch, or a local http server on a loopback port.
import "./local-tree.mjs";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fold } from "../lib/fold.mjs";
import { foldStatus } from "../lib/intake.mjs";
import {
  PULL_TOKEN_FILE,
  draftFromReport,
  makeIntakePullStep,
  neutralise,
  planPull,
  readPullToken,
  resolveOpsUrl,
  runIntakePull,
} from "../lib/intake-pull.mjs";
import { STEPS_MAX, validateEvent, validateItemFields } from "../lib/schema.mjs";
import { buildSnapshot } from "../lib/snapshot.mjs";
import { readAllEvents } from "../lib/store.mjs";
import { LEGACY_CONFIG } from "./legacy-config.mjs";
import { makeRegisterRepo } from "./register-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RF = resolve(HERE, "..", "bin", "rf.mjs");
const TOKEN = "7e".repeat(32); // a dummy strong token (64 hex)
const OPS = "https://ops.example.com";
const FILE_A = "a1".repeat(16);
const FILE_B = "b2".repeat(16);
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const rid = (n) =>
  `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const mkReport = (n, over = {}) => ({
  id: rid(n),
  shortId: `R-00000${n}`,
  member: "tester-1",
  createdAt: `2026-11-29T10:0${n}:00.000Z`,
  title: `Report number ${n}`,
  doing: "Saving an order",
  happened: "Nothing happened",
  expected: "It saves",
  page: "https://app.example.com/orders",
  signedInAs: "staff",
  device: "phone",
  severity: "stops",
  files: [],
  acked: false,
  ...over,
});

// ── neutralise ──────────────────────────────────────────────────────────────────────────────────
test("neutralise: NUL and every bidi control are removed", () => {
  assert.equal(neutralise("a\u0000b"), "ab");
  for (const c of ["‪", "‫", "‬", "‭", "‮", "⁦", "⁧", "⁨", "⁩", "‎", "‏"])
    assert.equal(neutralise(`x${c}y`), "xy", `U+${c.codePointAt(0).toString(16)}`);
  assert.equal(neutralise("plain text stays"), "plain text stays");
  assert.equal(neutralise("two\nlines\tand tab"), "two\nlines\tand tab");
});

test("neutralise: HTML is escaped", () => {
  assert.equal(neutralise("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;");
  assert.equal(neutralise('<img src=x onerror="a()">'), '&lt;img src=x onerror="a()"&gt;');
  assert.equal(neutralise("fish & chips"), "fish &amp; chips");
  assert.ok(!/[<>]/.test(neutralise("<a><b></b></a> >")));
});

test("neutralise: markdown that renders or links is made inert", () => {
  assert.equal(
    neutralise("[click](http://evil.example.com)"),
    "\\[click\\](http://evil.example.com)",
  );
  assert.equal(neutralise("# Heading"), "\\# Heading");
  assert.equal(neutralise("see #1234 for it"), "see \\#1234 for it", "no issue cross-reference");
  assert.equal(neutralise("a | b | c"), "a \\| b \\| c");
  assert.equal(neutralise("**bold** and _it_"), "\\*\\*bold\\*\\* and \\_it\\_");
  assert.equal(neutralise("`code`"), "\\`code\\`");
  assert.equal(neutralise("back\\slash"), "back\\\\slash");
  assert.equal(
    neutralise("> quoted"),
    "&gt; quoted",
    "a line-start quote cannot open a blockquote",
  );
  assert.equal(neutralise("line\n> second"), "line\n&gt; second");
});

test("neutralise: an @mention never notifies; an email stays readable", () => {
  assert.equal(neutralise("ask @lead now"), "ask ＠lead now");
  assert.ok(!/@\w/.test(neutralise("@lead @a_b @x1 team@example.com")));
  const mail = neutralise("write to jo@outside.com please");
  assert.equal(mail, "write to jo＠outside.com please");
  assert.match(mail, /jo.outside\.com/, "still readable");
  assert.equal(neutralise("price @ 5"), "price @ 5", "a lone @ is not a mention");
  assert.equal(neutralise("@"), "@");
});

test("neutralise: twice is never more dangerous than once", () => {
  const nasty = "<b>@lead</b> [x](y) ‮#1 | `z`\u0000";
  const twice = neutralise(neutralise(nasty));
  assert.ok(!/[<>\u0000‮]/.test(twice));
  assert.ok(!/@\w/.test(twice));
  assert.ok(!/(?<!\\)[\[\]`|#]/.test(twice));
});

// ── draftFromReport ─────────────────────────────────────────────────────────────────────────────
test("draftFromReport: one draft bug carrying the report id tag that foldStatus reads", () => {
  const r = mkReport(1, {
    files: [
      { id: FILE_A, type: "png" },
      { id: FILE_B, type: "jpg" },
    ],
  });
  const d = draftFromReport(r, { opsUrl: OPS });
  assert.equal(d.type, "bug");
  assert.equal(d.status, "draft");
  assert.equal(d.title, "Report number 1");
  assert.deepEqual(d.tags, [`intake:${r.id}`]);
  assert.equal(d.screen, "https://app.example.com/orders");
  assert.equal(
    d.evidence,
    `${OPS}/report/file/${FILE_A}`,
    "the first screenshot, on the Ops service",
  );
  assert.match(d.steps, /What she was doing: Saving an order/);
  assert.match(d.steps, /What happened: Nothing happened/);
  assert.match(d.steps, /What she expected: It saves/);
  assert.match(d.steps, /Signed in as staff, on a phone, how bad: stops/);
  assert.deepEqual(validateItemFields(d, { full: true }), []);
  const ev = {
    v: 1,
    id: "testbox-1795663777398-ab12",
    ts: "2026-11-29T10:00:00.000Z",
    machine: "testbox",
    actor: "tester-1",
    lane: null,
    kind: "item.new",
    item: "W-1",
    data: d,
  };
  assert.deepEqual(validateEvent(ev).errors, []);
  // PR-G's fold finds it by that tag
  const state = fold([ev]);
  assert.ok(state.items.get("W-1").tags.includes(`intake:${r.id}`));
});

test("draftFromReport: no screenshot and no page give null evidence and null screen", () => {
  const d = draftFromReport(mkReport(2, { files: [], page: "" }), { opsUrl: OPS });
  assert.equal(d.evidence, null);
  assert.equal(d.screen, null);
  const s = draftFromReport(mkReport(2, { files: [FILE_A] }), { opsUrl: `${OPS}/` });
  assert.equal(
    s.evidence,
    `${OPS}/report/file/${FILE_A}`,
    "ids as plain strings work; no double slash",
  );
});

test("draftFromReport: three 1000-character fields fit STEPS_MAX after neutralising, no split pair", () => {
  const r = mkReport(3, {
    doing: "<".repeat(1000),
    happened: `${"\u{1F600}".repeat(500)}`,
    expected: "[]#".repeat(333),
    title: "&".repeat(140),
    page: "<".repeat(200),
  });
  const d = draftFromReport(r, { opsUrl: OPS });
  assert.ok(d.steps.length <= STEPS_MAX, `steps ${d.steps.length}`);
  assert.ok(!lone.test(d.steps), "no lone surrogate");
  assert.ok(d.title.length <= 300 && !lone.test(d.title));
  assert.ok(d.screen.length <= 200);
  assert.ok(
    !/&[#\w]*$/.test(d.steps) && !/(?<!\\)\\$/.test(d.steps),
    "no half entity or dangling escape at the cut",
  );
  assert.deepEqual(validateItemFields(d, { full: true }), []);
  // a cut that would land inside an emoji drops the whole emoji
  const e = draftFromReport(
    mkReport(3, { doing: "", expected: "", happened: "\u{1F600}".repeat(1000) }),
    { opsUrl: OPS },
  );
  assert.ok(e.steps.length <= STEPS_MAX && !lone.test(e.steps));
});

test("draftFromReport: hostile text is neutralised in every field; a bad report is refused", () => {
  const r = mkReport(4, {
    title: "<b>@lead</b> [x](y)",
    happened: "ping @lead ‮ #7",
    page: "/orders?x=<script>",
  });
  const d = draftFromReport(r, { opsUrl: OPS });
  for (const text of [d.title, d.steps, d.screen]) {
    assert.ok(!/[<>‮]/.test(text) && !/@\w/.test(text), text);
  }
  assert.throws(() => draftFromReport(mkReport(4, { id: "../x" }), { opsUrl: OPS }), /report id/);
  assert.throws(() => draftFromReport(mkReport(4, { title: "" }), { opsUrl: OPS }));
  assert.throws(() => draftFromReport(mkReport(4), { opsUrl: "ftp://x" }), /ops url|address/i);
});

// ── planPull ────────────────────────────────────────────────────────────────────────────────────
const stateWith = (...tagSets) =>
  fold(
    tagSets.map((tags, i) => ({
      v: 1,
      id: `testbox-${String(1795663777398 + i)}-aaa${i}`,
      ts: "2026-11-29T10:00:00.000Z",
      machine: "testbox",
      actor: "tester-1",
      lane: null,
      kind: "item.new",
      item: `W-${i + 1}`,
      data: { title: "t", type: "bug", status: "draft", tags },
    })),
  );

test("planPull: a report that already has its draft is only acknowledged; the rest are written once", () => {
  const reports = [mkReport(1), mkReport(2), mkReport(2), mkReport(3)];
  const state = stateWith([`intake:${rid(1)}`], ["promoted"]);
  const plan = planPull(reports, state, { opsUrl: OPS });
  assert.deepEqual(plan.toAckOnly, [rid(1)]);
  assert.deepEqual(
    plan.toWrite.map((w) => w.reportId),
    [rid(2), rid(3)],
    "a repeat in one batch is written once",
  );
  assert.equal(plan.toWrite[0].fields.status, "draft");
  assert.deepEqual(plan.invalid, []);
  const bad = planPull([mkReport(5, { title: "" })], stateWith(), { opsUrl: OPS });
  assert.equal(bad.toWrite.length, 0);
  assert.equal(
    bad.invalid.length,
    1,
    "a report that cannot become a draft is reported, never written or acked",
  );
});

// ── the token, the address, the member ──────────────────────────────────────────────────────────
const tmpHome = () => mkdtempSync(join(tmpdir(), "rfops-pull-home-"));

test("readPullToken: missing and weak files are refused, and the token is never in the message", () => {
  const home = tmpHome();
  const missing = readPullToken(home);
  assert.equal(missing.token, undefined);
  assert.equal(missing.code, "no-token");
  assert.match(missing.error, new RegExp(PULL_TOKEN_FILE));
  writeFileSync(join(home, PULL_TOKEN_FILE), "short-weak-secret\n");
  const weak = readPullToken(home);
  assert.equal(weak.code, "weak-token");
  assert.ok(!weak.error.includes("short-weak-secret"), "the weak value is not printed");
  writeFileSync(join(home, PULL_TOKEN_FILE), `${TOKEN}\r\n`);
  const ok = readPullToken(home);
  assert.equal(ok.token, TOKEN, "one line, trimmed");
  assert.equal(ok.error, undefined);
  rmSync(home, { recursive: true, force: true });
});

test("resolveOpsUrl: RF_OPS_URL, https (or loopback), no trailing slash; unset is refused", () => {
  assert.equal(
    resolveOpsUrl({ RF_OPS_URL: "https://ops.example.com/" }).url,
    "https://ops.example.com",
  );
  assert.equal(
    resolveOpsUrl({ RF_OPS_URL: " https://ops.example.com " }).url,
    "https://ops.example.com",
  );
  assert.equal(resolveOpsUrl({ RF_OPS_URL: "http://127.0.0.1:4317" }).url, "http://127.0.0.1:4317");
  assert.equal(resolveOpsUrl({}).code, "no-url");
  assert.match(resolveOpsUrl({}).error, /RF_OPS_URL/);
  for (const bad of [
    "http://ops.example.com",
    "ftp://x",
    "not a url",
    "https://u:p@ops.example.com",
  ])
    assert.equal(resolveOpsUrl({ RF_OPS_URL: bad }).code, "bad-url", bad);
});

// ── a fake Ops service ──────────────────────────────────────────────────────────────────────────
function fakeOps(reports, { pageSize = 2, ackStatus = 200 } = {}) {
  const state = { reports: reports.map((r) => ({ ...r })), acked: [], calls: [], ackStatus };
  const reply = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  state.fetch = async (url, init = {}) => {
    const u = new URL(url);
    state.calls.push(`${init.method ?? "GET"} ${u.pathname}${u.search}`);
    if (init.headers?.authorization !== `Bearer ${TOKEN}`) return reply(401, {});
    if (u.pathname === "/api/intake" && (init.method ?? "GET") === "GET") {
      const open = state.reports.filter((r) => !r.acked);
      const after = u.searchParams.get("after");
      const from = after ? open.findIndex((r) => r.id === after) + 1 : 0;
      const page = open.slice(from, from + pageSize);
      return reply(200, {
        reports: page,
        next: from + pageSize < open.length ? page.at(-1).id : null,
      });
    }
    if (u.pathname === "/api/intake/ack" && init.method === "POST") {
      if (state.ackStatus !== 200) return reply(state.ackStatus, {});
      const { ids } = JSON.parse(init.body);
      for (const r of state.reports) if (ids.includes(r.id)) r.acked = true;
      state.acked.push(...ids);
      return reply(200, { acked: ids.length });
    }
    return reply(404, {});
  };
  return state;
}

// ── a temp specs clone ──────────────────────────────────────────────────────────────────────────
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const CONFIG = {
  ...structuredClone(LEGACY_CONFIG),
  members: [
    { id: "alex", name: "Alex Rivera", machine: null, lanes: ["macmini"], role: "builder" },
    { id: "sam", name: "Sam Lee", machine: null, lanes: ["qa"], role: "tester" },
  ],
  lanes: [
    ...LEGACY_CONFIG.lanes,
    { id: "qa", title: "Agent beta testing", machine: null, areas: ["*"] },
  ],
};
function makeSpecs(prefix) {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  const remote = join(tmp, "remote.git");
  git(tmp, "init", "--bare", "--quiet", "--initial-branch=main", remote);
  const specs = join(tmp, "specs");
  git(tmp, "clone", "--quiet", remote, specs);
  git(specs, "config", "user.name", "Pull Test");
  git(specs, "config", "user.email", "pull@example.com");
  writeFileSync(join(specs, "README.md"), "specs\n");
  mkdirSync(join(specs, "ops"), { recursive: true });
  writeFileSync(join(specs, "ops", "config.json"), JSON.stringify(CONFIG));
  git(specs, "add", "README.md");
  git(specs, "commit", "--quiet", "-m", "init");
  git(specs, "push", "--quiet", "-u", "origin", "main");
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, PULL_TOKEN_FILE), `${TOKEN}\n`);
  writeFileSync(join(home, "client-names.json"), JSON.stringify(["Zorbex Traders"]));
  return { tmp, remote, specs, home };
}
const newItems = (dir) => readAllEvents(dir).filter((e) => e.kind === "item.new");

const T = { timeout: 600000 };
let lib;
before(() => {
  lib = makeSpecs("rfops-pull-lib-");
});
after(() => rmSync(lib.tmp, { recursive: true, force: true }));
const libEnv = () => ({ RF_OPS_URL: OPS, RF_OPS_HOME: lib.home, RF_MACHINE: "testbox" });
const pull = (ops, extra = {}) =>
  runIntakePull({
    dir: lib.specs,
    home: lib.home,
    env: libEnv(),
    fetch: ops.fetch,
    machine: "testbox",
    ...extra,
  });

// ── T17 ─────────────────────────────────────────────────────────────────────────────────────────
test(
  "T17: three reports, pull twice: three drafts, then none; every id acknowledged",
  T,
  async () => {
    const ops = fakeOps([
      mkReport(1, { files: [{ id: FILE_A, type: "png" }] }),
      mkReport(2),
      mkReport(3),
    ]);
    const first = await pull(ops);
    assert.equal(first.ran, true);
    assert.equal(first.written, 3);
    assert.equal(first.acked, 3);
    assert.equal(first.ackError, null);
    const made = newItems(lib.specs);
    assert.equal(made.length, 3);
    for (const ev of made) {
      assert.equal(ev.actor, "tester-1", "written as the tester member");
      assert.equal(ev.data.status, "draft");
      assert.equal(ev.data.type, "bug");
      assert.match(ev.data.tags[0], /^intake:/);
      assert.match(ev.item, /^W-\d+$/);
    }
    assert.deepEqual(
      made.map((e) => e.data.tags[0]).sort(),
      [1, 2, 3].map((n) => `intake:${rid(n)}`),
    );
    assert.equal(
      made.find((e) => e.data.tags[0] === `intake:${rid(1)}`).data.evidence,
      `${OPS}/report/file/${FILE_A}`,
    );
    assert.deepEqual(
      [...ops.acked].sort(),
      [1, 2, 3].map(rid),
      "every id acknowledged, after the write",
    );
    assert.ok(
      ops.calls.some((c) => c.startsWith("GET /api/intake?after=")),
      "paged through next",
    );

    // the second pull finds nothing in the inbox and writes nothing
    const second = await pull(ops);
    assert.equal(second.written, 0);
    assert.equal(newItems(lib.specs).length, 3, "zero new drafts");
    // her page reads Received for each (PR-G's fold reads the tag)
    const state = fold(readAllEvents(lib.specs));
    const snap = { items: [...state.items.values()], bugs: [], sources: { bugs: { ok: true } } };
    assert.equal(foldStatus(rid(1), snap).key, "received");
  },
);

test(
  "T17: an acknowledgement that fails after a good write is safe; the next pull only acknowledges",
  T,
  async () => {
    const before = newItems(lib.specs).length;
    const ops = fakeOps([mkReport(4), mkReport(5)], { ackStatus: 500 });
    const a = await pull(ops);
    assert.equal(a.written, 2);
    assert.equal(a.acked, 0);
    assert.ok(a.ackError, "the failure is reported");
    assert.equal(newItems(lib.specs).length, before + 2);
    ops.ackStatus = 200;
    const b = await pull(ops);
    assert.equal(b.written, 0, "no second write");
    assert.equal(b.ackOnly, 2);
    assert.equal(b.acked, 2);
    assert.equal(newItems(lib.specs).length, before + 2);
    assert.deepEqual(ops.acked.sort(), [rid(4), rid(5)]);
  },
);

test(
  "T17: with appendEvents failing, nothing is acknowledged and the error surfaces",
  T,
  async () => {
    const before = newItems(lib.specs).length;
    const ops = fakeOps([mkReport(6), mkReport(7)]);
    await assert.rejects(
      () =>
        pull(ops, {
          appendEvents: async () => {
            throw new Error("push rejected");
          },
        }),
      /push rejected/,
    );
    assert.deepEqual(ops.acked, [], "zero acknowledged");
    assert.ok(!ops.calls.some((c) => c.startsWith("POST")), "no ack call at all");
    // a refused batch is a failure too
    await assert.rejects(
      () =>
        pull(ops, {
          appendEvents: async () => ({ events: [], refused: [{ error: "no" }], warnings: [] }),
        }),
      /refused/,
    );
    assert.deepEqual(ops.acked, []);
    assert.equal(newItems(lib.specs).length, before, "nothing written");
    // and the reports are still there for the next good pull
    const good = await pull(ops);
    assert.equal(good.written, 2);
    assert.deepEqual(ops.acked.sort(), [rid(6), rid(7)]);
  },
);

test("--dry plans and writes nothing, acknowledges nothing", T, async () => {
  const before = newItems(lib.specs).length;
  const ops = fakeOps([mkReport(8), mkReport(9)]);
  const r = await pull(ops, { dry: true });
  assert.equal(r.dry, true);
  assert.equal(r.plan.toWrite.length, 2);
  assert.equal(r.written, 0);
  assert.equal(newItems(lib.specs).length, before);
  assert.deepEqual(ops.acked, []);
  const gone = await pull(fakeOps([]));
  assert.equal(gone.written, 0);
});

test("a pull that cannot be configured or reached is a refusal, not a write", T, async () => {
  const ops = fakeOps([mkReport(1)]);
  const noUrl = await runIntakePull({
    dir: lib.specs,
    home: lib.home,
    env: { RF_OPS_HOME: lib.home },
    fetch: ops.fetch,
    machine: "testbox",
  });
  assert.equal(noUrl.ran, false);
  assert.equal(noUrl.code, "no-url");
  const empty = tmpHome();
  const noTok = await runIntakePull({
    dir: lib.specs,
    home: empty,
    env: libEnv(),
    fetch: ops.fetch,
    machine: "testbox",
  });
  assert.equal(noTok.code, "no-token");
  assert.deepEqual(ops.calls, [], "no request without a token and an address");
  // a service that answers 401 or fails: an error that never carries the token
  const wrong = { fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }) };
  await assert.rejects(
    () => pull(wrong),
    (e) => /401/.test(e.message) && !e.message.includes(TOKEN),
  );
  const boom = {
    fetch: async () => {
      throw new Error(`connect failed Authorization: Bearer ${TOKEN}`);
    },
  };
  await assert.rejects(
    () => pull(boom),
    (e) => !e.message.includes(TOKEN),
  );
  rmSync(empty, { recursive: true, force: true });
});

// ── the 5-minute pass ───────────────────────────────────────────────────────────────────────────
test("sync pass: runs when the token file exists, skips when not, an error never stops the pass", async () => {
  const home = tmpHome();
  const logs = [];
  const calls = [];
  const mk = (run) =>
    makeIntakePullStep({
      dir: "/specs",
      home,
      env: { RF_OPS_URL: OPS },
      log: (m) => logs.push(m),
      run,
    });
  // no token file: skipped quietly, nothing run, nothing logged
  const none = await mk(async () => calls.push("ran"))();
  assert.deepEqual(none, { appended: 0, skipped: true });
  assert.deepEqual(calls, []);
  assert.deepEqual(logs, []);
  // token file present: the same core runs, inside the held lock
  writeFileSync(join(home, PULL_TOKEN_FILE), `${TOKEN}\n`);
  const ran = await mk(async (args) => {
    calls.push(args);
    return { ran: true, written: 2, ackOnly: 1, acked: 3 };
  })();
  assert.equal(ran.appended, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lockHeld, true);
  assert.equal(calls[0].dir, "/specs");
  // a pull error: one redacted line, the pass goes on
  const failed = await mk(async () => {
    throw new Error(`fetch failed Authorization: Bearer ${TOKEN}`);
  })();
  assert.equal(failed.appended, 0);
  assert.equal(logs.length, 1, "one line");
  assert.ok(!logs[0].includes(TOKEN) && !/\n/.test(logs[0]));
  assert.match(logs[0], /intake pull/);
  rmSync(home, { recursive: true, force: true });
});

// ── rejectReason ────────────────────────────────────────────────────────────────────────────────
const NOW = Date.parse("2026-11-29T11:00:00.000Z");
test("rejectReason: a schema field, kept by the fold and the snapshot, read by foldStatus", () => {
  assert.deepEqual(validateItemFields({ rejectReason: "Works as designed." }, { full: false }), []);
  assert.deepEqual(validateItemFields({ rejectReason: null }, { full: false }), []);
  assert.notDeepEqual(validateItemFields({ rejectReason: "x".repeat(601) }, { full: false }), []);
  assert.notDeepEqual(validateItemFields({ rejectReason: 5 }, { full: false }), []);
  const d = draftFromReport(mkReport(1), { opsUrl: OPS });
  const ts = (min) => new Date(Date.parse("2026-11-29T10:00:00.000Z") + min * 60000).toISOString();
  const ev = (kind, data, min) => ({
    v: 1,
    id: `testbox-${String(Date.parse(ts(min))).padStart(13, "0")}-aaaa`,
    ts: ts(min),
    machine: "testbox",
    actor: kind === "item.new" ? "tester-1" : "lead",
    lane: kind === "item.new" ? null : "lead",
    kind,
    item: "W-1",
    data,
  });
  const events = [
    ev("item.new", d, 0),
    ev(
      "item.edit",
      { fields: { tags: [...d.tags, "rejected"], rejectReason: "It works as designed." } },
      1,
    ),
    ev("status", { status: "dropped", note: "triage: not filed: It works as designed." }, 2),
  ];
  for (const e of events) assert.deepEqual(validateEvent(e).errors, [], e.kind);
  assert.equal(fold(events).items.get("W-1").rejectReason, "It works as designed.");
  assert.equal(fold(events.slice(0, 1)).items.get("W-1").rejectReason, null, "null by default");
  const snap = buildSnapshot({
    sources: {
      specs: {
        ok: true,
        at: NOW,
        tried: NOW,
        error: null,
        intervalSec: 30,
        data: { config: CONFIG, events },
      },
    },
    config: CONFIG,
    now: NOW,
    machine: "pc",
  });
  const item = snap.items.find((i) => i.id === "W-1");
  assert.equal(item.rejectReason, "It works as designed.", "the snapshot keeps it");
  const status = foldStatus(rid(1), snap);
  assert.equal(status.key, "rejected");
  assert.equal(status.label, "Not a bug");
  assert.equal(status.reason, "It works as designed.");
});

// ── the CLI, end to end against a local http server ─────────────────────────────────────────────
let cli;
let server;
let ops;
let cliEnv;
before(async () => {
  cli = makeSpecs("rfops-pull-cli-");
  const product = makeRegisterRepo(join(cli.tmp, "product"));
  ops = fakeOps(
    [mkReport(1, { title: "Save fails" }), mkReport(2, { title: "Total off" }), mkReport(3)],
    { pageSize: 2 },
  );
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const r = await ops.fetch(`http://x${req.url}`, {
      method: req.method,
      headers: { authorization: req.headers.authorization },
      body: Buffer.concat(chunks).toString("utf8"),
    });
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(JSON.stringify(await r.json()));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  cliEnv = {
    ...process.env,
    RF_OPS_HOME: cli.home,
    RF_SPECS_DIR: cli.specs,
    RF_SPECS_REMOTE: cli.remote,
    RF_MACHINE: "testbox",
    RF_REPO_ROOT: product,
    RF_NO_SYNC: "1",
    RF_OPS_URL: `http://127.0.0.1:${server.address().port}`,
  };
  for (const k of ["RF_LANE", "RF_ACTOR", "RF_MEMBER"]) delete cliEnv[k];
});
after(async () => {
  await new Promise((done) => server?.close(done));
  server?.closeAllConnections?.();
  rmSync(cli?.tmp ?? "", { recursive: true, force: true });
});
function rf(args, extra = {}) {
  return new Promise((res) => {
    execFile(
      process.execPath,
      [RF, ...args],
      { env: { ...cliEnv, ...extra }, encoding: "utf8", timeout: 200000, cwd: cli.tmp },
      (err, stdout, stderr) =>
        res({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
    );
  });
}
const LEAD = { RF_LANE: "lead" };
const SAM = { RF_MEMBER: "sam" };

test(
  "rf triage pull: lead only; refuses without a token; --dry; writes drafts; again writes none",
  T,
  async () => {
    let r = await rf(["triage", "pull"], SAM);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /refused: rf triage pull is limited to the lanes lead and coordinator/);

    const tokenPath = join(cli.home, PULL_TOKEN_FILE);
    const keep = readFileSync(tokenPath, "utf8");
    rmSync(tokenPath);
    r = await rf(["triage", "pull"], LEAD);
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(PULL_TOKEN_FILE));
    writeFileSync(tokenPath, "weak-secret\n");
    r = await rf(["triage", "pull"], LEAD);
    assert.equal(r.code, 1);
    assert.ok(!r.stderr.includes("weak-secret") && !r.stdout.includes("weak-secret"));
    writeFileSync(tokenPath, keep);
    r = await rf(["triage", "pull"], { ...LEAD, RF_OPS_URL: "" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /RF_OPS_URL/);

    r = await rf(["triage", "pull", "--dry", "--json"], LEAD);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).toWrite.length, 3);
    assert.equal(newItems(cli.specs).length, 0, "--dry wrote nothing");
    assert.deepEqual(ops.acked, []);

    r = await rf(["triage", "pull"], LEAD);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /3 report/);
    assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), "the token is never printed");
    assert.equal(newItems(cli.specs).length, 3);
    assert.equal(ops.acked.length, 3);

    r = await rf(["triage"], SAM);
    assert.match(r.stdout, /3 drafts waiting for triage/);
    r = await rf(["triage", "pull"], LEAD);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(newItems(cli.specs).length, 3, "the second pull writes nothing");
  },
);

test(
  "rf triage reject: the reason rides on the draft, and her page shows Not a bug with it",
  T,
  async () => {
    let r = await rf(
      ["triage", "reject", "W-1", "--reason", "Rounding is per line by design"],
      LEAD,
    );
    assert.equal(r.code, 0, r.stderr);
    r = await rf(["item", "show", "W-1", "--json"], SAM);
    const w1 = JSON.parse(r.stdout);
    assert.equal(w1.status, "dropped");
    assert.ok(w1.tags.includes("rejected"));
    assert.equal(w1.rejectReason, "Rounding is per line by design");
    const reportId = w1.tags.find((t) => t.startsWith("intake:")).slice(7);
    const s = foldStatus(reportId, { items: [w1], bugs: [], sources: { bugs: { ok: true } } });
    assert.equal(s.label, "Not a bug");
    assert.equal(s.reason, "Rounding is per line by design");
  },
);
