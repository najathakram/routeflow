// node --test .claude/hooks/fleet-hooks.spec.mjs
// Items 2-9: each hook's run() driven with a temp home, an injected clock and (stale-checkout) a fake git. No network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as ask from "./ask-record.mjs";
import * as assign from "./assign-guard.mjs";
import { HOUR, REPO_ROOT, readJsonl, verdict } from "./lib/rf.mjs";
import * as orders from "./orders-expiry.mjs";
import * as qc from "./question-count.mjs";
import * as reprint from "./state-reprint.mjs";
import * as stale from "./stale-checkout.mjs";
import * as guard from "./main-checkout-guard.mjs";
import * as gate from "./start-gate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse("2026-11-30T00:00:00Z");
const lead = { RF_LANE: "lead" };
const mk = (over = {}) => {
  const home = mkdtempSync(join(tmpdir(), "rf-home-"));
  const root = mkdtempSync(join(tmpdir(), "rf-root-"));
  mkdirSync(join(root, ".claude", "routines"), { recursive: true });
  writeFileSync(join(root, ".claude", "routines", "modes.json"), JSON.stringify(over.modes ?? {}));
  return { home, root, now: NOW, env: lead, cwd: root };
};
const jf = (dir, name, v) => writeFileSync(join(dir, name), JSON.stringify(v));
const hookOut = (s) => JSON.parse(s).hookSpecificOutput;

test("verdict: warn by default, deny in enforce, override passes and is logged, bad overrides ignored", () => {
  const c = mk({ modes: { x: "enforce", w: "warn", o: "off" } });
  const v = (id) => verdict({ id, what: "w", why: "y", home: c.home, now: NOW, root: c.root });
  assert.match(hookOut(v("w")).additionalContext, /WARN-ONLY.*overrides\.json/s);
  assert.equal(hookOut(v("x")).permissionDecision, "deny");
  assert.equal(v("o"), "");
  jf(c.home, "overrides.json", {
    x: { reason: "r", created: NOW - 1000, expires: NOW + HOUR - 2000 },
  });
  assert.equal(v("x"), "");
  assert.equal(readJsonl(join(c.home, "override-log.jsonl")).length, 1);
  for (const bad of [
    { reason: "r", created: NOW - 1000, expires: NOW + HOUR + 5000 }, // over one hour
    { reason: " ", created: NOW - 1000, expires: NOW + 1000 }, // no reason
    { reason: "r", created: NOW - 5000, expires: NOW - 1000 }, // expired
  ]) {
    jf(c.home, "overrides.json", { x: bad });
    assert.equal(hookOut(v("x")).permissionDecision, "deny");
  }
});

test("ask-record: the lead's own sweep and usage-check cron prompts are not owner asks", () => {
  const c = mk();
  for (const p of [
    "Lead overnight sweep (owner asleep since 05:39Z 12-04; owner words: do it all). Use the panel?",
    "Lean lead sweep (owner out; finishing AZ items; questions held). Do these steps: 1. Run date -u.",
    "Lead usage check (owner standing rule): call get_usage. At >=90% weekly, refresh the state.",
    "USAGE CHECK (lead, hourly): call get_usage and refresh the handoff.",
    "LEAD SWEEP (owner away): audit all lanes and report.",
  ])
    ask.run({ hook_event_name: "UserPromptSubmit", prompt: p, session_id: "s1" }, c);
  assert.equal(ask.openAsks(c.home).length, 0);
  ask.run(
    {
      hook_event_name: "UserPromptSubmit",
      prompt: "can you sweep the lanes now?",
      session_id: "s1",
    },
    c,
  );
  assert.equal(ask.openAsks(c.home).length, 1);
});

test("ask-record: records lead asks, skips scheduled, other sessions and non-lead; prints open asks at start", () => {
  const c = mk();
  const submit = (prompt, ctx = c) =>
    ask.run({ hook_event_name: "UserPromptSubmit", prompt, session_id: "s1" }, ctx);
  submit("can you build the backlog tonight?");
  submit("IDLE SWEEP: check lanes?");
  submit('<cross-session from="x">hi?</cross-session>');
  for (const p of [
    "<system-reminder>x?</system-reminder>",
    '<cross-session-message from="s2">take bk-1?</cross-session-message>',
    "<task-notification>done?</task-notification>",
    "<agent-message>hi?</agent-message>",
    "[SYSTEM NOTIFICATION - NOT USER INPUT]\nbuilder finished?",
    "UserPromptSubmit hook additional context: x?",
    "ok", // under 3 words, no question: not an ask
    "yes please",
  ])
    submit(p);
  submit("builder talk?", { ...c, env: { RF_LANE: "bk-1" } });
  assert.equal(ask.openAsks(c.home).length, 1);
  const out = hookOut(
    ask.run({ hook_event_name: "SessionStart", source: "startup" }, { ...c, now: NOW + 3 * HOUR }),
  );
  assert.match(out.additionalContext, /OPEN OWNER ASKS \(1/);
  assert.match(out.additionalContext, /3 h old/);
  assert.equal(ask.run({ hook_event_name: "SessionStart", source: "compact" }, c), "");
  const id = ask.openAsks(c.home)[0].id;
  assert.match(id, /^a[0-9a-z]+[0-9a-f]{4}$/);
  writeFileSync(
    join(c.home, "asks.jsonl"),
    readFileSync(join(c.home, "asks.jsonl"), "utf8") + JSON.stringify({ type: "close", id }) + "\n",
  );
  assert.equal(ask.openAsks(c.home).length, 0);
});

test("ask-record: a 3-word order counts as an ask; capitalised tag kept; ids unique; 72 h and 15-row print limits", () => {
  const c = mk();
  const submit = (prompt, now = NOW) =>
    ask.run({ hook_event_name: "UserPromptSubmit", prompt, session_id: "s1" }, { ...c, now });
  submit("merge it now");
  submit("<Note> keep the footer links");
  submit("go");
  assert.deepEqual(
    ask.openAsks(c.home).map((a) => a.text),
    ["merge it now", "<Note> keep the footer links"],
  );
  submit("same millisecond one?");
  submit("same millisecond two?");
  const ids = ask.openAsks(c.home).map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length);
  const d = mk();
  for (let i = 0; i < 20; i++)
    ask.run(
      { hook_event_name: "UserPromptSubmit", prompt: `fresh ask number ${i}?` },
      { ...d, now: NOW + i },
    );
  ask.run(
    { hook_event_name: "UserPromptSubmit", prompt: "very old ask?" },
    { ...d, now: NOW - 80 * HOUR },
  );
  const t = ask.renderOpen(d.home, NOW + HOUR);
  assert.match(t, /OPEN OWNER ASKS \(20 under 72 h/);
  assert.equal(t.split("\n").length - 1, 15);
  assert.match(t, /fresh ask number 19\?/);
  assert.doesNotMatch(t, /fresh ask number 4\?|very old ask/);
  assert.equal(ask.openAsks(d.home).length, 21); // the file keeps everything
});

test("state-reprint: only on compact or resume; prints handoff state lines, asks, seats, question count", () => {
  const c = mk();
  const dir = join(c.root, ".claude", "handoffs");
  mkdirSync(dir);
  const longNow = `Now: ${"x".repeat(700)}`;
  const longNext = `Next: ${"y".repeat(400)} merge 4600`;
  writeFileSync(
    join(dir, "2026-11-29-b.md"),
    `# Card\nStatus: dropped first\nState: 3 PRs open\nnoise\n${longNext}\nBlocked: none\n${longNow}\n`,
  );
  writeFileSync(join(dir, "2026-11-30-next-lead-prompt.md"), "State: prompt\n");
  // Older date in the name loses even with a newer mtime; same date: newer mtime wins.
  const older = join(dir, "2026-11-28-z.md");
  writeFileSync(older, "State: older card\n");
  const sameDay = join(dir, "2026-11-29-a.md");
  writeFileSync(sameDay, "State: same day, earlier\n");
  utimesSync(sameDay, new Date(NOW - 10 * HOUR), new Date(NOW - 10 * HOUR));
  jf(c.home, "seats.json", {
    machine: "pc",
    caps: { pc: 4 },
    seats: [{ item: "bk-1" }, { item: "bk-2" }],
  });
  ask.run({ hook_event_name: "UserPromptSubmit", prompt: "ship it?" }, c);
  writeFileSync(
    join(c.home, "question-count.jsonl"),
    [
      { ts: new Date(NOW - HOUR).toISOString(), count: 2 },
      { ts: new Date(NOW - 30 * HOUR).toISOString(), count: 9 },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  assert.equal(reprint.run({ hook_event_name: "SessionStart", source: "startup" }, c), "");
  const t = hookOut(
    reprint.run({ hook_event_name: "SessionStart", source: "compact" }, c),
  ).additionalContext;
  assert.match(t, /HANDOFF CARD 2026-11-29-b\.md/);
  assert.match(t, /State: 3 PRs open/);
  assert.ok(t.includes(longNext), "a middle state line keeps up to 600 characters");
  assert.match(t, /Blocked: none/);
  assert.ok(t.includes(longNow.slice(0, 600)), "the last state line keeps 600 characters");
  assert.ok(!t.includes(longNow.slice(0, 601)), "and no more");
  assert.doesNotMatch(t, /dropped first|noise|State: prompt|older card|same day/);
  assert.match(t, /OPEN OWNER ASKS \(1/);
  assert.match(t, /SEATS: 2 of 4 builders on pc\./);
  assert.doesNotMatch(t, /recount/);
  assert.match(t, /last 24 h: 2 in 1 closing messages/);
  const stale = join(c.home, "seats.json");
  utimesSync(stale, new Date(Date.now() - 5 * HOUR), new Date(Date.now() - 5 * HOUR));
  const t2 = hookOut(
    reprint.run({ hook_event_name: "SessionStart", source: "resume" }, { ...c, now: Date.now() }),
  ).additionalContext;
  assert.match(t2, /seats\.json is 5 h old: recount before trusting/);
});

test("stale-checkout: loud line with the safe command past the threshold; silent below and on git error", () => {
  const c = mk();
  const out = hookOut(
    stale.run({ hook_event_name: "SessionStart" }, c, () => "495\n"),
  ).additionalContext;
  assert.match(out, /495 commits behind/);
  assert.match(out, /git show origin\/master:<path>/);
  assert.match(out, /node scripts\/fleet\/session-tree\.mjs <name>/); // A2: the one command for a fresh tree
  assert.equal(
    stale.run({ hook_event_name: "SessionStart" }, c, () => "5\n"),
    "",
  );
  const boom = () => {
    throw new Error("no git");
  };
  assert.equal(stale.run({ hook_event_name: "SessionStart" }, c, boom), "");
});

test("orders-expiry: prints expired and invalid, not live ones", () => {
  const c = mk();
  assert.equal(orders.run({ hook_event_name: "SessionStart" }, c), "");
  jf(join(c.root, ".claude", "routines"), "orders.json", {
    orders: [
      { id: "o1", text: "no builds", expires: "2026-11-29T12:00:00Z" },
      { id: "o2", text: "live", expires: "2026-12-05T00:00:00Z" },
      { id: "o3", text: "no date" },
    ],
  });
  const t = hookOut(orders.run({ hook_event_name: "SessionStart" }, c)).additionalContext;
  assert.match(t, /o1: expired/);
  assert.match(t, /o3: no valid expires/);
  assert.doesNotMatch(t, /o2/);
});

test("question-count: counts prose questions outside code fences, logs a count only, never the text", () => {
  const c = mk();
  const text = "Fine.\nShould I merge?\n```\nwhat?\n```\nOk\n> quoted?\nWhich one (A or B)?";
  assert.equal(qc.countQuestions(text), 2);
  qc.run({ session_id: "s", last_assistant_message: "Do you want X?\nDone." }, c);
  qc.run({ session_id: "s" }, c); // no text visible: nothing written
  const rows = readJsonl(join(c.home, "question-count.jsonl"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1);
  assert.equal(JSON.stringify(rows).includes("Do you want"), false);
  const tp = join(c.home, "t.jsonl");
  const row = { type: "assistant", message: { content: [{ type: "text", text: "A?\nB?" }] } };
  writeFileSync(tp, JSON.stringify(row) + "\n");
  assert.equal(qc.lastAssistantText({ transcript_path: tp }), "A?\nB?");
});

test("assign-guard: warns on the same item to a different session within 2 hours only", () => {
  const c = mk();
  const send = (to, message, now = NOW) =>
    assign.run({ tool_name: "SendMessage", tool_input: { to, message } }, { ...c, now });
  assert.equal(send("sess-a", "Brief follows.\nTAKE: bk-12 and W-1437"), "");
  assert.equal(send("sess-a", "ASSIGN: bk-12"), "");
  assert.match(
    hookOut(send("sess-b", "assign: bk-12\nstart now", NOW + HOUR)).additionalContext,
    /bk-12 -> sess-a/,
  );
  // Loose wording is not an assignment: no warning and nothing recorded.
  const before = readJsonl(join(c.home, "assignments.jsonl")).length;
  assert.equal(send("sess-c", "FYI the bk-12 build went green", NOW + HOUR), "");
  assert.equal(send("sess-c", "take bk-12 and work on it", NOW + HOUR), "");
  assert.equal(send("sess-r", "role: reviewer\nReview the bk-12 PR, item bk-12", NOW + HOUR), "");
  assert.equal(readJsonl(join(c.home, "assignments.jsonl")).length, before);
  assert.equal(send("sess-d", "TAKE: W1437", NOW + 3 * HOUR), "");
  assert.deepEqual(assign.assignedItems("x bk-1\n  take: bk-2, B1520\nASSIGNED: bk-3"), [
    "bk-2",
    "b-1520",
  ]);
  assert.deepEqual(assign.itemsIn("bk-12-14, W1437, SA-1332, B-1520"), [
    "bk-12-14",
    "w-1437",
    "sa-1332",
    "b-1520",
  ]);
});

test("assign-guard enforce: a denied send is not recorded as an assignment", () => {
  const c = mk({ modes: { "assign-guard": "enforce" } });
  const send = (to, message) =>
    assign.run({ tool_name: "SendMessage", tool_input: { to, message } }, c);
  assert.equal(send("sess-a", "TAKE: bk-7"), "");
  assert.equal(hookOut(send("sess-b", "ASSIGN: bk-7")).permissionDecision, "deny");
  const rows = readJsonl(join(c.home, "assignments.jsonl"));
  assert.deepEqual(
    rows.map((r) => r.to),
    ["sess-a"],
  );
});

test("orders-expiry: machine-local orders in the home folder are read too; junk rows ignored", () => {
  const c = mk();
  jf(c.home, "orders.json", {
    orders: [{ id: "mem", text: "ceiling", expires: "2026-11-29T00:00:00Z" }, null, 7],
  });
  assert.match(
    hookOut(orders.run({ hook_event_name: "SessionStart" }, c)).additionalContext,
    /mem: expired/,
  );
  jf(c.home, "orders.json", { orders: "nope" });
  assert.equal(orders.run({ hook_event_name: "SessionStart" }, c), "");
});

test("question-count: a transcript tail whose first row is cut still finds the last assistant text", () => {
  const c = mk();
  const tp = join(c.home, "big.jsonl");
  const filler = JSON.stringify({ type: "user", message: { content: "x".repeat(1000) } }) + "\n";
  const last = { type: "assistant", message: { content: [{ type: "text", text: "Merge now?" }] } };
  writeFileSync(tp, filler.repeat(400) + JSON.stringify(last) + "\n");
  assert.equal(qc.lastAssistantText({ transcript_path: tp }), "Merge now?");
  assert.equal(qc.lastAssistantText({ transcript_path: join(c.home, "missing.jsonl") }), null);
});

test("every new hook exits 0 on garbage stdin, prints nothing and at most one stderr line", () => {
  const names = [
    "ask-record",
    "state-reprint",
    "stale-checkout",
    "orders-expiry",
    "start-gate",
    "question-count",
    "assign-guard",
  ];
  for (const f of names)
    for (const input of [
      "{not json",
      "",
      "null",
      "[]",
      '{"hook_event_name":42,"tool_input":"x"}',
    ]) {
      const env = { ...process.env, RF_LOCAL_HOME: mkdtempSync(join(tmpdir(), "rf-g-")) };
      const r = spawnSync(process.execPath, [join(HERE, `${f}.mjs`)], {
        input,
        encoding: "utf8",
        cwd: REPO_ROOT,
        env,
      });
      assert.equal(r.status, 0, `${f} <- ${input}`);
      assert.ok(r.stderr.trim().split("\n").length <= 1, `${f} <- ${input}`);
      assert.equal(r.stdout, "", `${f} <- ${input}`);
    }
});

test("lib: BOM on stdin and in a lead-written JSON file is ignored; a relative script path still runs the hook", () => {
  const home = mkdtempSync(join(tmpdir(), "rf-bom-"));
  writeFileSync(
    join(home, "orders.json"),
    "\uFEFF" + JSON.stringify({ orders: [{ id: "b1", expires: "2020-01-01T00:00:00Z" }] }),
  );
  const r = spawnSync(process.execPath, [".claude/hooks/orders-expiry.mjs"], {
    input: "\uFEFF" + JSON.stringify({ hook_event_name: "SessionStart" }),
    encoding: "utf8",
    cwd: REPO_ROOT,
    env: { ...process.env, RF_LOCAL_HOME: home },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /b1: expired/);
  assert.equal(r.stderr, "");
});

test("lib: readJsonl reads only the tail and skips the row the cut lands in", () => {
  const home = mkdtempSync(join(tmpdir(), "rf-tail-"));
  const f = join(home, "big.jsonl");
  writeFileSync(
    f,
    JSON.stringify({ n: 0, pad: "y".repeat(300 * 1024) }) + "\n" + JSON.stringify({ n: 1 }) + "\n",
  );
  assert.deepEqual(readJsonl(f), [{ n: 1 }]);
});

// ---- start-gate: role only from an explicit line in the first 3 non-empty lines, else subagent_type; nothing else.
const fullSeats = (home, extra = {}) =>
  jf(home, "seats.json", {
    machine: "pc",
    caps: { pc: 4, laptop: 2 },
    seats: [1, 2, 3, 4].map((i) => ({ item: `bk-${i}`, machine: "pc" })),
    ...extra,
  });
// W-1955: a builder brief carries Step 0 (KNOW) and a Variation map. The helpers append both to a string prompt so the
// older rows keep testing seats, ranked ids and panel records; rawAgent/rawSession send the prompt as written.
const SECTIONS =
  "\n\n## Step 0 (KNOW)\ngraph@abc radius b: none\ncode-map INDEX row: units\n## Variation map\nrow 1: entry A, admin, twice, 390\nrow 2: entry B, old data";
const withSections = (ti) =>
  typeof ti?.prompt === "string" ? { ...ti, prompt: ti.prompt + SECTIONS } : ti;
const rawAgent = (tool_input) => ({ tool_name: "Agent", tool_input });
const rawSession = (tool_input) => ({ tool_name: "mcp__ccd_session__start_session", tool_input });
const agent = (tool_input) => rawAgent(withSections(tool_input));
const session = (tool_input) => rawSession(withSections(tool_input));

test("start-gate: seat cap and ranked id; warn default, deny in enforce; missing files never refuse", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  const start = session({ name: "x", prompt: "role: builder\ndo bk-12 now" });
  assert.match(hookOut(gate.run(start, c)).additionalContext, /no seats\.json.*no ranked\.json/);
  fullSeats(c.home);
  jf(c.home, "ranked.json", { items: ["bk-12", { id: "W-1437" }] });
  const full = hookOut(gate.run(start, c));
  assert.equal(full.permissionDecision, "deny");
  assert.match(full.permissionDecisionReason, /4 builders already hold seats on pc, cap is 4/);
  jf(c.home, "seats.json", { machine: "pc", caps: { pc: 4 }, seats: [{ item: "bk-1" }] });
  assert.equal(gate.run(start, c), "");
  const noId = gate.run(session({ prompt: "role: builder\ndo bk-120 now" }), c);
  assert.match(hookOut(noId).permissionDecisionReason, /no item id from the ranked list/);
  const warn = gate.run(session({ prompt: "role: builder\ndo something" }), {
    ...c,
    root: mk().root,
  });
  assert.match(hookOut(warn).additionalContext, /WARN-ONLY/);
  assert.equal(gate.run(start, { ...c, env: { RF_LANE: "bk-1" } }), "");
  jf(c.home, "seats.json", { machine: "pc", caps: { pc: 1 }, seats: "junk" });
  assert.equal(gate.run(start, c), "", "a non-array seats list counts as empty");
});

test("start-gate is enforced in the repo's modes.json (drill part 5 passed 2026-11-30): a 9th PC builder is denied", () => {
  const repoModes = JSON.parse(
    readFileSync(join(REPO_ROOT, ".claude", "routines", "modes.json"), "utf8"),
  );
  assert.equal(repoModes["start-gate"], "enforce");
  assert.equal(repoModes["assign-guard"], "warn", "assign-guard stays warn-only");
  const c = mk({ modes: repoModes });
  jf(c.home, "seats.json", {
    machine: "pc",
    caps: { pc: 8, laptop: 3 },
    seats: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ item: `bk-${i}`, machine: "pc" })),
  });
  jf(c.home, "ranked.json", { items: ["bk-12"] });
  const ninth = hookOut(gate.run(session({ prompt: "role: builder\ndo bk-12 now" }), c));
  assert.equal(ninth.permissionDecision, "deny");
  assert.match(ninth.permissionDecisionReason, /8 builders already hold seats on pc, cap is 8/);
});

test("start-gate: a role line on line 1 or 3 counts, on line 4 it does not", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  fullSeats(c.home);
  jf(c.home, "ranked.json", { items: ["bk-09"] });
  const l1 = gate.run(
    agent({ subagent_type: "general-purpose", prompt: "Role: Builder\nfix bk-09" }),
    c,
  );
  assert.equal(hookOut(l1).permissionDecision, "deny");
  const l3 = gate.run(agent({ prompt: "Brief\n\n  bk-09 totals\n  role: builder  \nmore" }), c);
  assert.equal(hookOut(l3).permissionDecision, "deny");
  const l4 = hookOut(gate.run(agent({ prompt: "a\nb\nc bk-09\nrole: builder" }), c));
  assert.equal(l4.permissionDecision, undefined);
  assert.match(
    l4.additionalContext,
    /names bk-09 but has no `role: builder` \/ `role: reviewer` line: not counted/,
  );
  // W-1955: a role line that STARTS with the role counts even with trailing text; a role deeper than line 3 does not.
  assert.equal(gate.classify(agent({ prompt: "role: builder please" })), "builder");
  assert.equal(gate.classify(agent({ prompt: "Role: Reviewer (W-1955, seat A)\nx" })), "reviewer");
  assert.equal(
    gate.classify(agent({ prompt: "role: builders\nx" })),
    "none",
    "a longer word is no role",
  );
  assert.equal(
    gate.classify(agent({ prompt: "role: builder-x\nx" })),
    "none",
    "nor a hyphenated one",
  );
  assert.equal(
    gate.classify(agent({ prompt: "please note role: builder" })),
    "none",
    "starts the line",
  );
});

test("start-gate: a reviewer brief quoting the builder brief is not counted and not denied at 4/4", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  fullSeats(c.home);
  jf(c.home, "ranked.json", { items: ["bk-09"] });
  const brief =
    "role: reviewer\nReview PR for bk-09.\nThe builder brief was:\n> x\nrole: builder\nbuild bk-09";
  assert.equal(gate.run(agent({ subagent_type: "general-purpose", prompt: brief }), c), "");
  assert.equal(gate.run(session({ name: "bk-09", prompt: brief }), c), "");
});

test("start-gate: subagent_type decides only when there is no role line", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  fullSeats(c.home);
  jf(c.home, "ranked.json", { items: ["bk-09"] });
  assert.equal(
    hookOut(gate.run(agent({ subagent_type: "builder", prompt: "bk-09" }), c)).permissionDecision,
    "deny",
  );
  assert.equal(
    hookOut(
      gate.run({ tool_name: "Task", tool_input: { subagent_type: "builder", prompt: "bk-09" } }, c),
    ).permissionDecision,
    "deny",
  );
  assert.equal(
    gate.run(agent({ subagent_type: "feature-reviewer", prompt: "review bk-09" }), c),
    "",
  );
  assert.equal(gate.run(agent({ subagent_type: "qa-engineer", prompt: "verify bk-09" }), c), "");
  assert.equal(
    gate.run(agent({ subagent_type: "builder", prompt: "role: reviewer\nbk-09" }), c),
    "",
    "role line wins",
  );
});

test("start-gate: no role line and a ranked item gives the note, never a count or deny, in any mode", () => {
  for (const mode of ["warn", "enforce"]) {
    const c = mk({ modes: { "start-gate": mode } });
    fullSeats(c.home);
    jf(c.home, "ranked.json", { items: ["bk-09"] });
    for (const p of [
      agent({
        subagent_type: "general-purpose",
        description: "Revert the bk-09 change",
        prompt: "go",
      }),
      session({ name: "bk-09", prompt: "build it" }),
      session({ name: "lt-build-2", title: "R-424 review", prompt: "bk-09" }),
    ]) {
      const out = hookOut(gate.run(p, c));
      assert.equal(out.permissionDecision, undefined, `${mode} ${JSON.stringify(p)}`);
      assert.match(out.additionalContext, /^start-gate: names bk-09 but has no/);
    }
    assert.equal(gate.run(agent({ prompt: "look at the board" }), c), "");
    assert.equal(gate.run(session({ proposal_id: "p1" }), c), "");
  }
});

test("start-gate: an old seats.json says so", () => {
  const c = mk();
  jf(c.home, "seats.json", { machine: "pc", caps: { pc: 4 }, seats: [] });
  jf(c.home, "ranked.json", { items: ["bk-12"] });
  utimesSync(join(c.home, "seats.json"), new Date(NOW - 3 * HOUR), new Date(NOW - 3 * HOUR));
  const out = gate.run(agent({ subagent_type: "builder", prompt: "bk-12" }), c);
  assert.match(hookOut(out).additionalContext, /seats\.json is 3 h old: recount before trusting/);
});

// ---- start-gate: a builder on a risky ranked item (money, db, tenancy, signin) needs a panel decision record.
const panelSeats = (home) => jf(home, "seats.json", { machine: "pc", caps: { pc: 4 }, seats: [] });

test("start-gate: risky item without a decision record is refused in enforce, warned in warn", () => {
  for (const risk of ["money", "db", "tenancy", "signin", "Database", "sign-in"]) {
    const c = mk({ modes: { "start-gate": "enforce" } });
    panelSeats(c.home);
    jf(c.home, "ranked.json", { items: [{ id: "bk-12", risk }] });
    const out = hookOut(gate.run(session({ prompt: "role: builder\nbuild bk-12" }), c));
    assert.equal(out.permissionDecision, "deny", risk);
    assert.match(
      out.permissionDecisionReason,
      /bk-12 has risk class \S+ and no architect-panel decision record: run \/architect-panel bk-12/,
    );
    assert.match(out.permissionDecisionReason, /risky items build only from a panel decision/);
  }
  const w = mk();
  panelSeats(w.home);
  jf(w.home, "ranked.json", { items: [{ id: "bk-12", risk: "money", decision: "" }] });
  const warn = hookOut(gate.run(agent({ subagent_type: "builder", prompt: "bk-12" }), w));
  assert.equal(warn.permissionDecision, undefined);
  assert.match(warn.additionalContext, /^WARN-ONLY.*run \/architect-panel bk-12/s);
});

test("start-gate: a decision path to an existing file clears it; a missing file does not", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  const abs = join(c.home, "panel", "decision.md");
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, "# decision");
  seatFiles(dirname(abs));
  const start = session({ prompt: "role: builder\nbuild bk-12" });
  jf(c.home, "ranked.json", { items: [{ id: "bk-12", risk: "money", decision: abs }] });
  assert.equal(gate.run(start, c), "", "absolute path that exists");
  jf(c.home, "ranked.json", {
    items: [{ id: "bk-12", risk: "db", decision: "panel/decision.md" }],
  });
  assert.equal(gate.run(start, c), "", "path relative to home that exists");
  jf(c.home, "ranked.json", { items: [{ id: "bk-12", risk: "db", decision: "panel/nope.md" }] });
  const gone = hookOut(gate.run(start, c));
  assert.equal(gone.permissionDecision, "deny");
  assert.match(
    gone.permissionDecisionReason,
    /bk-12 decision record panel\/nope\.md not found: run \/architect-panel bk-12/,
  );
});

test("start-gate: no risk class, other risk words, reviewers, role-less and non-lead starts are never panel-refused", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  jf(c.home, "ranked.json", {
    items: ["bk-1", { id: "bk-2" }, { id: "bk-3", risk: "ui" }, { id: "bk-4", risk: "money" }],
  });
  for (const id of ["bk-1", "bk-2"])
    assert.equal(gate.run(session({ prompt: `role: builder\nbuild ${id}` }), c), "", id);
  const ui = hookOut(gate.run(session({ prompt: "role: builder\nbuild bk-3" }), c));
  assert.equal(ui.permissionDecision, undefined, "an unknown risk word is a note, never a deny");
  assert.match(ui.additionalContext, /^start-gate: bk-3 risk "ui" is not a panel class/);
  assert.equal(gate.run(session({ prompt: "role: reviewer\nreview bk-4" }), c), "");
  const roleless = hookOut(gate.run(session({ name: "bk-4", prompt: "build it" }), c));
  assert.equal(roleless.permissionDecision, undefined);
  assert.match(roleless.additionalContext, /^start-gate: names bk-4 but has no/);
  const builder4 = session({ prompt: "role: builder\nbuild bk-4" });
  assert.equal(gate.run(builder4, { ...c, env: { RF_LANE: "bk-1" } }), "", "non-lead");
});

test("start-gate: seat cap and missing panel record are both named in one refusal", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  fullSeats(c.home);
  jf(c.home, "ranked.json", { items: [{ id: "bk-12", risk: "tenancy" }] });
  const out = hookOut(gate.run(session({ prompt: "role: builder\nbuild bk-12" }), c));
  assert.match(out.permissionDecisionReason, /cap is 4; bk-12 has risk class tenancy/);
});

test("start-gate: every ranked id the brief names is panel-checked, not only the first", () => {
  for (const [items, brief] of [
    [["bk-1", { id: "bk-9", risk: "money" }], "build bk-9 (after bk-1 lands)"],
    [[{ id: "bk-9", risk: "money" }, "bk-1"], "build bk-1; do not touch bk-9"],
  ]) {
    for (const mode of ["warn", "enforce"]) {
      const c = mk({ modes: { "start-gate": mode } });
      panelSeats(c.home);
      jf(c.home, "ranked.json", { items });
      const out = hookOut(gate.run(session({ prompt: `role: builder\n${brief}` }), c));
      const text = mode === "enforce" ? out.permissionDecisionReason : out.additionalContext;
      if (mode === "enforce") assert.equal(out.permissionDecision, "deny", brief);
      else assert.equal(out.permissionDecision, undefined, brief);
      assert.match(text, /bk-9 has risk class money .*run \/architect-panel bk-9/, brief);
    }
  }
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  jf(c.home, "ranked.json", {
    items: [
      { id: "bk-8", risk: "db" },
      { id: "bk-9", risk: "money" },
    ],
  });
  const both = hookOut(gate.run(session({ prompt: "role: builder\nbk-8 then bk-9" }), c));
  assert.match(both.permissionDecisionReason, /run \/architect-panel bk-8; bk-9 has risk/);
});

test("start-gate: risk aliases map to the four classes, arrays count, unknown words get a note", () => {
  const cases = {
    signin: ["auth", "login", "sign in", "sign-in", "Sign In", "signin", "sign_in", " sign  in "],
    money: ["billing", "payment", "invoice", "ledger", "money"],
    db: ["migration", "schema", "prisma", "database", "db"],
    tenancy: ["tenant", "multi-tenant", "tenancy"],
  };
  for (const [cls, words] of Object.entries(cases))
    for (const risk of [...words, ...words.map((w) => [w])]) {
      assert.equal(gate.riskOf(risk).risk, cls, JSON.stringify(risk));
      const c = mk({ modes: { "start-gate": "enforce" } });
      panelSeats(c.home);
      jf(c.home, "ranked.json", { items: [{ id: "bk-12", risk }] });
      const out = hookOut(gate.run(session({ prompt: "role: builder\nbuild bk-12" }), c));
      assert.equal(out.permissionDecision, "deny", JSON.stringify(risk));
      assert.match(out.permissionDecisionReason, new RegExp(`bk-12 has risk class ${cls} `));
    }
  assert.equal(gate.riskOf(["ui", "payment"]).risk, "money", "any risky element counts");
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  jf(c.home, "ranked.json", {
    items: [
      { id: "bk-12", risk: "perf" },
      { id: "bk-13", risk: [] },
    ],
  });
  const odd = hookOut(gate.run(session({ prompt: "role: builder\nbuild bk-12" }), c));
  assert.equal(odd.permissionDecision, undefined);
  assert.match(odd.additionalContext, /bk-12 risk "perf" is not a panel class/);
  assert.equal(gate.run(session({ prompt: "role: builder\nbuild bk-13" }), c), "", "empty array");
});

test("start-gate: the decision path must be a file; '.' and a directory are refused", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  mkdirSync(join(c.home, "panel"), { recursive: true });
  const start = session({ prompt: "role: builder\nbuild bk-12" });
  for (const decision of [".", "panel", join(c.home, "panel")]) {
    jf(c.home, "ranked.json", { items: [{ id: "bk-12", risk: "money", decision }] });
    const out = hookOut(gate.run(start, c));
    assert.equal(out.permissionDecision, "deny", decision);
    assert.match(out.permissionDecisionReason, /not found: run \/architect-panel bk-12/);
  }
});

test("start-gate: machine from host/target, local/this, hosts map, caps key; unknown gets a note", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  jf(c.home, "seats.json", {
    machine: "pc",
    caps: { pc: 1, laptop: 1 },
    hosts: { "win-laptop": "laptop" },
    seats: [{ item: "bk-1" }, { item: "bk-2", machine: "laptop" }],
  });
  jf(c.home, "ranked.json", { items: ["bk-12"] });
  const at = (extra) => gate.run(agent({ subagent_type: "builder", prompt: "bk-12", ...extra }), c);
  for (const extra of [{}, { host: "local" }, { target: "this" }, { host: "pc" }])
    assert.match(
      hookOut(at(extra)).permissionDecisionReason,
      /seats on pc, cap is 1/,
      JSON.stringify(extra),
    );
  assert.match(
    hookOut(at({ host: "win-laptop" })).permissionDecisionReason,
    /seats on laptop, cap is 1/,
  );
  assert.match(
    hookOut(at({ target: "laptop" })).permissionDecisionReason,
    /seats on laptop, cap is 1/,
  );
  const unknown = hookOut(at({ host: "mac-mini" }));
  assert.equal(unknown.permissionDecision, undefined);
  assert.match(
    unknown.additionalContext,
    /unknown machine mac-mini: not counted, add it to seats\.json hosts/,
  );
});

// ---- start-gate (W-1955): Step 0 (KNOW) and, for risky or screen items, a Variation map; warn vs enforce.
test("start-gate: a builder brief with no Step 0 (KNOW) is refused in enforce, warned in warn; with it, clear", () => {
  for (const mode of ["enforce", "warn"]) {
    const c = mk({ modes: { "start-gate": mode } });
    panelSeats(c.home);
    jf(c.home, "ranked.json", { items: ["bk-1"] });
    const bare = hookOut(gate.run(rawSession({ prompt: "role: builder (bk-1)\nbuild bk-1" }), c));
    const text = bare.permissionDecisionReason ?? bare.additionalContext;
    assert.match(text, /no `## Step 0 \(KNOW\)` section/, mode);
    assert.equal(bare.permissionDecision, mode === "enforce" ? "deny" : undefined, mode);
    if (mode === "warn") assert.match(bare.additionalContext, /^WARN-ONLY/);
    const ok = gate.run(
      rawSession({
        prompt:
          "role: builder\nbuild bk-1\n## Step 0 (KNOW)\ngraph@abc radius: none\ncode-map row: units",
      }),
      c,
    );
    assert.equal(ok, "", mode);
  }
});

test("start-gate: Step 0 may sit in a named brief file; _common.md never counts", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  jf(c.home, "ranked.json", { items: ["bk-1"] });
  mkdirSync(join(c.root, "local-assets", "briefs"), { recursive: true });
  writeFileSync(
    join(c.root, "local-assets", "briefs", "w1.md"),
    "# bk-1\n## Step 0 (KNOW)\ngraph@abc radius: none\ncode-map row: units\n",
  );
  writeFileSync(
    join(c.root, "local-assets", "briefs", "_common.md"),
    "## Step 0 (KNOW)\n## Variation map\n",
  );
  const prompt = (b) =>
    `role: builder\nbk-1. Brief: local-assets/briefs/${b}. Common: local-assets/briefs/_common.md`;
  assert.equal(gate.run(rawAgent({ prompt: prompt("w1.md") }), c), "", "named brief has Step 0");
  const common = hookOut(gate.run(rawAgent({ prompt: prompt("nope.md") }), c));
  assert.equal(common.permissionDecision, "deny", "a missing brief and _common.md do not count");
  assert.match(common.permissionDecisionReason, /Step 0/);
});

test("start-gate: a risky or screen item also needs a Variation map; a plain item does not", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  const dec = join(c.home, "decision.md");
  writeFileSync(dec, "ruling");
  seatFiles(c.home);
  jf(c.home, "ranked.json", {
    items: [
      { id: "bk-plain" },
      { id: "bk-money", risk: "money", decision: dec },
      { id: "bk-screen", screen: true },
      { id: "bk-kind", kind: "screen" },
    ],
  });
  const step0 = "\n## Step 0 (KNOW)\ngraph@abc radius: none\ncode-map row: units";
  const start = (id, extra = "") =>
    rawSession({ prompt: `role: builder\nbuild ${id}${step0}${extra}` });
  assert.equal(gate.run(start("bk-plain"), c), "", "plain item: Step 0 is enough");
  for (const id of ["bk-money", "bk-screen", "bk-kind"]) {
    const raw = gate.run(start(id), c);
    assert.notEqual(raw, "", id + " gave empty");
    const out = hookOut(raw);
    assert.equal(out.permissionDecision, "deny", id);
    assert.match(
      out.permissionDecisionReason,
      new RegExp(`${id} is a risky or screen item and the brief has no .{0,3}## Variation map`),
      id,
    );
    assert.equal(
      gate.run(start(id, "\n## Variation map\nrow 1: entry A, twice\nrow 2: old data, 390"), c),
      "",
      `${id} with the map`,
    );
  }
  const w = mk();
  panelSeats(w.home);
  jf(w.home, "ranked.json", { items: [{ id: "bk-screen", screen: true }] });
  const warn = hookOut(gate.run(start("bk-screen"), w));
  assert.equal(warn.permissionDecision, undefined);
  assert.match(warn.additionalContext, /^WARN-ONLY.*Variation map/s);
});

// R-3173: line-start headings with real content only. The builder card text brief.mjs injects must not satisfy the gate.
test("start-gate: the builder card, placeholders and one-line sections do not satisfy Step 0 or the Variation map", async () => {
  const { readFileSync: rd } = await import("node:fs");
  const card = rd(join(HERE, "..", "..", "scripts", "brief", "roles", "builder.md"), "utf8");
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  jf(c.home, "ranked.json", { items: [{ id: "bk-screen", screen: true }] });
  const start = (body) => rawSession({ prompt: `role: builder\nbuild bk-screen\n${body}` });
  const denied = (body, re) => {
    const out = hookOut(gate.run(start(body), c));
    assert.equal(out.permissionDecision, "deny");
    assert.match(out.permissionDecisionReason, re);
  };
  denied(card, /no .{0,3}## Step 0 \(KNOW\).{0,3} section/); // the reviewer's probe: a screen brief made only of the card
  denied("## Step 0 (KNOW)\ngraph@abc radius: none", /Step 0/); // one line
  denied("## Step 0 (KNOW)\n<graph radius output>\n<code-map rows>", /Step 0/); // placeholders
  denied("## Step 0 (KNOW)\nTODO\nTODO", /Step 0/);
  const s0 = "## Step 0 (KNOW)\ngraph@abc radius b: none\ncode-map row: units\n";
  denied(s0 + "## Variation map\nrow 1", /Variation map/);
  denied(s0 + "## Variation map\n<rows>\nrow 2", /Variation map/);
  denied(s0 + card, /Variation map/);
  assert.equal(gate.run(start(s0 + "## Variation map\nrow 1: entry A\nrow 2: old data"), c), "");
  assert.equal(
    gate.hasSection("  ## Step 0 (KNOW)\na\nb", /^#{1,6}[ \t]+Step 0 \(KNOW\)[ \t]*$/i),
    true,
  );
  assert.equal(
    gate.hasSection("- `## Step 0 (KNOW)`: a\nb\nc", /^#{1,6}[ \t]+Step 0 \(KNOW\)[ \t]*$/i),
    false,
  );
});

// W-2075: an item not in ranked.json still starts when the board says it is a P0/P1 bug or the child of a ranked item.
test("start-gate: a P0/P1 bug or a child of a ranked item starts without a ranked.json row (W-2075)", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  jf(c.home, "ranked.json", { items: ["W-100"] });
  mkdirSync(join(c.home, "ops"), { recursive: true });
  jf(join(c.home, "ops"), "last-snapshot.json", {
    generatedAt: new Date().toISOString(),
    items: [
      { id: "B1710", type: "bug", priority: "P1", status: "live" },
      { id: "B1700", type: "bug", priority: "P1", parent: null },
      { id: "B1701", type: "bug", priority: "P0", parent: null },
      { id: "B1702", type: "bug", priority: "P2", parent: null },
      { id: "W-101", type: "feature", priority: "P2", parent: "W-100" },
      { id: "W-102", type: "feature", priority: "P2", parent: "W-999" },
      { id: "B1703", type: "bug", priority: "P1", parent: null, tags: ["money"] },
    ],
  });
  const start = (id) => session({ prompt: `role: builder\nfix ${id}` });
  for (const id of ["B1700", "B1701", "W-101"]) assert.equal(gate.run(start(id), c), "", id);
  for (const id of ["B1702", "W-102"]) {
    const out = hookOut(gate.run(start(id), c));
    assert.equal(out.permissionDecision, "deny", id);
    assert.match(out.permissionDecisionReason, /no item id from the ranked list/);
  }
  const risky = hookOut(gate.run(start("B1703"), c));
  assert.equal(risky.permissionDecision, "deny");
  assert.match(risky.permissionDecisionReason, /B1703 has risk class money and no architect-panel/);
  assert.equal(hookOut(gate.run(start("B1710"), c)).permissionDecision, "deny", "already live");
  const snap = JSON.parse(readFileSync(join(c.home, "ops", "last-snapshot.json"), "utf8"));
  jf(join(c.home, "ops"), "last-snapshot.json", { ...snap, generatedAt: "2026-01-01T00:00:00Z" });
  assert.equal(hookOut(gate.run(start("B1700"), c)).permissionDecision, "deny", "stale snapshot");
  // An unreadable board keeps today's behaviour.
  writeFileSync(join(c.home, "ops", "last-snapshot.json"), "{not json");
  assert.equal(hookOut(gate.run(start("B1700"), c)).permissionDecision, "deny");
});

// W-2076a: no file under apps/ or packages/ is created or changed in the MAIN checkout; worktrees and local-assets are fine.
test("main-checkout-guard: refuses app code writes in the main checkout, allows worktrees and reads (W-2076)", () => {
  const c = mk({ modes: { "main-checkout-guard": "enforce" } });
  const main = mkdtempSync(join(tmpdir(), "rf-main-"));
  mkdirSync(join(main, ".git"));
  const wt = mkdtempSync(join(tmpdir(), "rf-wt-"));
  writeFileSync(join(wt, ".git"), "gitdir: elsewhere");
  const file = (root, ...p) => join(root, ...p);
  const w = (tool_name, fp, cwd = main) => ({ tool_name, cwd, tool_input: { file_path: fp } });
  const sh = (command, cwd = main, tool_name = "Bash") => ({
    tool_name,
    cwd,
    tool_input: { command },
  });
  const denied = (p) => hookOut(guard.run(p, c)).permissionDecision === "deny";
  for (const t of ["Write", "Edit", "MultiEdit"]) {
    assert.ok(denied(w(t, file(main, "apps", "api", "src", "x.ts"))), t);
    assert.ok(denied(w(t, file(main, "packages", "pricing", "i.ts"))), t);
  }
  assert.equal(guard.run(w("Write", file(main, "local-assets", "plan.md")), c), "");
  assert.equal(guard.run(w("Edit", file(main, ".claude", "hooks", "x.mjs")), c), "");
  assert.equal(guard.run(w("Write", file(wt, "apps", "api", "x.ts"), wt), c), "", "worktree");
  const fwd = (x) => x.replace(/\\/g, "/");
  assert.ok(
    denied(w("Write", fwd(file(main, "apps", "api", "x.ts")))),
    "forward-slash from main cwd",
  );
  assert.ok(
    denied(w("Edit", fwd(file(main, "packages", "t", "x.ts")), wt)),
    "main path from a worktree cwd",
  );
  assert.ok(denied(w("Write", fwd(file(main, "APPS", "api", "x.ts")).toLowerCase())), "case");
  assert.equal(guard.run(w("Write", "apps/api/x.ts", wt), c), "", "worktree-relative");
  assert.equal(
    guard.run(w("Write", fwd(file(main, "local-assets", "a.md")), wt), c),
    "",
    "local-assets",
  );
  assert.ok(denied(w("NotebookEdit", file(main, "apps", "n.ipynb"))));
  for (const cmd of ["sed -i s/a/b/ apps/x.ts", "echo hi > packages/a.ts"])
    assert.equal(guard.run(sh(cmd), c), "", "shell is not parsed: " + cmd);
  assert.equal(guard.run({ tool_name: "Write", tool_input: {} }, c), "", "no path: fail open");
});

// ---- W-2154: start-gate efficiency (seat files, line-numbered refusals, --check, shipped work).
const S0 = "## Step 0 (KNOW)\ngraph@abc radius: none\ncode-map row: units\n";
const seatFiles = (dir, n = 5) => {
  mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= n; i++) writeFileSync(join(dir, `seat-${i}.md`), "seat");
};

test("start-gate: a money or db decision folder needs 5 seat files; tenancy and a plain decision do not (W-2154)", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  const dir = join(c.home, "panel-x");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "decision.md"), "ruling");
  const start = rawSession({ prompt: `role: builder\nbuild bk-12\n${S0}## Variation map\nr1\nr2` });
  for (const risk of ["money", "db"]) {
    jf(c.home, "ranked.json", {
      items: [{ id: "bk-12", risk, decision: join(dir, "decision.md") }],
    });
    const out = hookOut(gate.run(start, c));
    assert.equal(out.permissionDecision, "deny", risk);
    assert.match(out.permissionDecisionReason, /panel-x has 0 of 5 seat-\* files/, risk);
    seatFiles(dir, 4);
    assert.match(hookOut(gate.run(start, c)).permissionDecisionReason, /has 4 of 5 seat/, risk);
    seatFiles(dir);
    assert.equal(gate.run(start, c), "", `${risk} with 5 seats`);
    for (const f of ["seat-1.md", "seat-2.md", "seat-3.md", "seat-4.md", "seat-5.md"])
      rmSync(join(dir, f));
  }
  jf(c.home, "ranked.json", {
    items: [{ id: "bk-12", risk: "tenancy", decision: join(dir, "decision.md") }],
  });
  assert.equal(gate.run(start, c), "", "tenancy (Lens/Quick) is unchanged");
});

test("start-gate: a refusal names the bad Step 0 line and why (W-2154)", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  jf(c.home, "ranked.json", { items: ["bk-1"] });
  const why = (body) => {
    const out = hookOut(gate.run(rawSession({ prompt: `role: builder\nbuild bk-1\n${body}` }), c));
    assert.equal(out.permissionDecision, "deny");
    return out.permissionDecisionReason;
  };
  // role is line 1, build line 2, the Step 0 heading line 3.
  assert.match(
    why("## Step 0 (KNOW)\ngraph@abc radius: none\n## Variation map\nrow"),
    /prompt line 5: a heading closes the section after 1 real line/,
  );
  assert.match(
    why("## Step 0 (KNOW)\n<graph radius output>\ncode-map row: units"),
    /prompt line 4: placeholder `<graph radius output>`/,
  );
  assert.match(why("## Step 0 (KNOW)\nonly one line"), /prompt line 3: only 1 real line/);
});

test("start-gate --check: dry run prints pass or fail with reasons and starts nothing (W-2154)", () => {
  const home = mkdtempSync(join(tmpdir(), "rf-check-"));
  jf(home, "ranked.json", { items: ["bk-1"] });
  const file = join(home, "brief.md");
  const run = (text) => {
    writeFileSync(file, text);
    return spawnSync(process.execPath, [join(HERE, "start-gate.mjs"), "--check", file], {
      encoding: "utf8",
      env: { ...process.env, RF_LOCAL_HOME: home },
    });
  };
  const bad = run("role: builder\nbuild bk-1\n## Step 0 (KNOW)\n<x>\ny\n");
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^FAIL/);
  assert.match(bad.stdout, /line 4: placeholder/);
  const good = run(`role: builder\nbuild bk-1\n${S0}`);
  assert.equal(good.status, 0, good.stdout);
  assert.match(good.stdout, /^PASS/);
});

test("start-gate: an item already on origin/master is refused without follow-up-of: #N (W-2154)", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  jf(c.home, "ranked.json", { items: ["bk-1", "bk-2"] });
  c.shipped = (id) => (id === "bk-1" ? "abc1234 feat: bk-1 (#77)" : null);
  const start = (extra = "") => rawSession({ prompt: `role: builder\nbuild bk-1 ${extra}\n${S0}` });
  const out = hookOut(gate.run(start(), c));
  assert.equal(out.permissionDecision, "deny");
  assert.match(
    out.permissionDecisionReason,
    /bk-1 already shipped \(abc1234 feat: bk-1 \(#77\)\).*follow-up-of: #N/,
  );
  assert.equal(gate.run(start("follow-up-of: #77"), c), "", "with the follow-up line");
  assert.equal(gate.run(rawSession({ prompt: `role: builder\nbuild bk-2\n${S0}` }), c), "");
});

// ---- W-2154 fix round (R-3376): seat layouts, grandfather cutoff, all risk classes, subject-only shipped match.
test("start-gate: seat layouts, tier: Full header, grandfather cutoff, every risk class (W-2154 F1, F2)", () => {
  const c = mk({ modes: { "start-gate": "enforce" } });
  panelSeats(c.home);
  const start = rawSession({ prompt: `role: builder\nbuild bk-12\n${S0}## Variation map\nr1\nr2` });
  const fresh = (name, files, head = "ruling") => {
    const dir = join(c.home, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "decision.md"), head);
    for (const f of files) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), "x");
    }
    return join(dir, "decision.md");
  };
  const rank = (decision, risk = "money") =>
    jf(c.home, "ranked.json", { items: [{ id: "bk-12", risk, decision }] });
  const five = (ext) => [1, 2, 3, 4, 5].map((i) => `seat-${i}.${ext}`);
  rank(fresh("json", five("json")));
  assert.equal(gate.run(start, c), "", "seat-*.json layout");
  rank(
    fresh(
      "sub",
      [1, 2, 3, 4, 5].map((i) => `seats/a${i}.txt`),
    ),
  );
  assert.equal(gate.run(start, c), "", "seats/ subfolder");
  rank(fresh("full", [], "# Decision\ntier: Full\nruling"));
  assert.equal(gate.run(start, c), "", "tier: Full header");
  const lens = fresh("lens", [], "# Decision\ntier: Lens\nruling");
  rank(lens);
  assert.match(
    hookOut(gate.run(start, c)).permissionDecisionReason,
    /has 0 of 5 seat/,
    "fresh Lens",
  );
  utimesSync(lens, new Date("2026-12-10T00:00:00Z"), new Date("2026-12-10T00:00:00Z"));
  assert.equal(gate.run(start, c), "", "decision older than the cutoff is grandfathered");
  rank(fresh("both", []), ["signin", "money"]);
  assert.match(
    hookOut(gate.run(start, c)).permissionDecisionReason,
    /is money: .*has 0 of 5/,
    "F2",
  );
  assert.deepEqual(gate.riskOf(["signin", "money"]).risks, ["signin", "money"]);
});

test("start-gate: shippedOn matches the commit subject only (W-2154 F3)", () => {
  const repo = mkdtempSync(join(tmpdir(), "rf-git-"));
  const git = (...a) =>
    spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], {
      encoding: "utf8",
    });
  git("init", "-q");
  git(
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "feat: other thing",
    "-m",
    "mentions W-77 in the body",
  );
  git("update-ref", "refs/remotes/origin/master", "HEAD");
  assert.equal(gate.shippedOn(repo, "W-77"), null, "body mention does not count");
  git("commit", "-q", "--allow-empty", "-m", "feat: do W-77 (#9)");
  git("update-ref", "refs/remotes/origin/master", "HEAD");
  assert.match(gate.shippedOn(repo, "W-77"), /feat: do W-77 \(#9\)/);
  assert.equal(gate.shippedOn(repo, "W-7"), null, "word-bounded");
});
