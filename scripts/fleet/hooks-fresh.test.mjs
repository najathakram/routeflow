// node --test scripts/fleet/hooks-fresh.test.mjs
// Owner 11-29: every routine needs an enforcer or a visible freshness number. Eight hooks wrote no log, so their
// firing could not be proven (infra finalize 12-02). Pins: the fire log helper, the hooks-fresh rule, and that each
// of the eight records its fire.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FIRED_MAX_BYTES,
  appendFire,
  firedLogPath,
  outcomeOf,
  recordFireOnExit,
} from "../lib/hook-fired.mjs";
import {
  HOOK_WINDOWS_MIN,
  evaluate,
  readFires,
  readSessions,
  runHooksFresh,
} from "./hooks-fresh.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hooks-fresh-"));
const MIN = 60_000;
const NOW = Date.parse("2026-12-02T05:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const lines = (f) =>
  fs
    .readFileSync(f, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

test("firedLogPath: ~/.routeflow/hooks/fired.jsonl, RF_HOOKS_FIRED_LOG moves it", () => {
  assert.equal(firedLogPath({}, "/h"), path.join("/h", ".routeflow", "hooks", "fired.jsonl"));
  assert.equal(firedLogPath({ RF_HOOKS_FIRED_LOG: "/x/f.jsonl" }, "/h"), "/x/f.jsonl");
});

test("appendFire: one JSON line {hook, at, outcome, cwd}; creates the folder", () => {
  const f = path.join(tmp(), "deep", "fired.jsonl");
  const env = { RF_HOOKS_FIRED_LOG: f };
  assert.equal(appendFire("stop", "ok", { env, now: () => NOW, cwd: "C:/wt/a" }), true);
  assert.equal(appendFire("ops-stop", "block", { env, now: () => NOW + 1, cwd: "C:/wt/a" }), true);
  assert.deepEqual(lines(f), [
    { hook: "stop", at: iso(NOW), outcome: "ok", cwd: "C:/wt/a" },
    { hook: "ops-stop", at: iso(NOW + 1), outcome: "block", cwd: "C:/wt/a" },
  ]);
});

test("appendFire: skipped in CI and with RF_HOOKS_FIRED_LOG=off (test runs are not fires)", () => {
  const d = tmp();
  const f = path.join(d, "fired.jsonl");
  assert.equal(appendFire("stop", "ok", { env: { CI: "true", RF_HOOKS_FIRED_LOG: f } }), false);
  assert.equal(appendFire("stop", "ok", { env: { RF_HOOKS_FIRED_LOG: "off" } }), false);
  assert.equal(fs.existsSync(f), false);
});

test("appendFire: past the size cap the log rotates to .1 (one generation) and keeps appending", () => {
  const f = path.join(tmp(), "fired.jsonl");
  const env = { RF_HOOKS_FIRED_LOG: f };
  assert.ok(FIRED_MAX_BYTES >= 256 * 1024 && FIRED_MAX_BYTES <= 4 * 1024 * 1024);
  fs.writeFileSync(f, "x".repeat(300) + "\n");
  fs.writeFileSync(`${f}.1`, "old generation\n");
  appendFire("stop", "ok", { env, now: () => NOW, maxBytes: 200, cwd: "c" });
  assert.equal(fs.readFileSync(`${f}.1`, "utf8"), "x".repeat(300) + "\n");
  assert.deepEqual(lines(f), [{ hook: "stop", at: iso(NOW), outcome: "ok", cwd: "c" }]);
});

test("appendFire never throws: an unwritable path returns false", () => {
  const d = tmp();
  const blocker = path.join(d, "file");
  fs.writeFileSync(blocker, "");
  const env = { RF_HOOKS_FIRED_LOG: path.join(blocker, "sub", "fired.jsonl") };
  assert.doesNotThrow(() => appendFire("stop", "ok", { env }));
  assert.equal(appendFire("stop", "ok", { env }), false);
});

test("outcomeOf: 0 ok, 2 block (a hook's refusal), other codes named", () => {
  assert.deepEqual(
    [outcomeOf(0), outcomeOf(2), outcomeOf(1), outcomeOf(undefined)],
    ["ok", "block", "exit 1", "ok"],
  );
});

test("recordFireOnExit: a real hook process writes one line with its exit outcome", () => {
  const d = tmp();
  const f = path.join(d, "fired.jsonl");
  const url = new URL("../lib/hook-fired.mjs", import.meta.url).href;
  for (const [code, want] of [
    [0, "ok"],
    [2, "block"],
  ]) {
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { recordFireOnExit } from ${JSON.stringify(url)}; recordFireOnExit("t-hook"); process.exit(${code});`,
      ],
      { env: { ...process.env, CI: "", RF_HOOKS_FIRED_LOG: f }, encoding: "utf8" },
    );
    assert.equal(r.status, code, r.stderr);
    assert.equal(lines(f).at(-1).outcome, want);
    assert.equal(lines(f).at(-1).hook, "t-hook");
  }
  assert.doesNotThrow(() => recordFireOnExit("x", { onExit: () => { throw new Error("no"); } })); // prettier-ignore
});

// --- hooks-fresh -------------------------------------------------------------------------------------------------
const fire = (hook, minAgo, cwd = "C:/ClaudeCode/wt/x") => ({
  hook,
  at: iso(NOW - minAgo * MIN),
  outcome: "ok",
  cwd,
});
const session = (minAgo) => ({ lastActiveAt: iso(NOW - minAgo * MIN) });
/** A temp tree; `hooked` gives it scripts/lib/hook-fired.mjs (a checkout whose hooks can record a fire). */
const tree = (hooked) => {
  const t = tmp();
  if (hooked) {
    fs.mkdirSync(path.join(t, "scripts", "lib"), { recursive: true });
    fs.writeFileSync(path.join(t, "scripts", "lib", "hook-fired.mjs"), "");
  }
  return t;
};
/** A status file as ops-status writes it: lastActiveAt, cwd, worktree (forward slashes). */
const statusFile = (dir, name, minAgo, t) =>
  fs.writeFileSync(
    path.join(dir, `${name}.json`),
    JSON.stringify({ ...session(minAgo), cwd: t, worktree: t.replace(/\\/g, "/") }),
  );

test("HOOK_WINDOWS_MIN names exactly the eight unprovable hooks", () => {
  assert.deepEqual(Object.keys(HOOK_WINDOWS_MIN).sort(), [
    "assign-guard",
    "check-git-hooks",
    "ops-stop",
    "orders-expiry",
    "post_tool_use",
    "start-gate",
    "start-load",
    "stop",
  ]);
});

test("evaluate: STALE only when sessions were active in the hook's window and it never fired there", () => {
  const windows = { stop: 60, "start-load": 1440 };
  const r = evaluate({
    windows,
    now: NOW,
    fires: [fire("start-load", 300), fire("stop", 90)],
    sessions: [session(10), session(500)],
    tmpRoot: "C:/Temp",
  });
  assert.deepEqual(
    r.map((x) => [x.hook, x.state, x.active, x.fires]),
    [
      ["stop", "STALE", 1, 0],
      ["start-load", "fresh", 2, 1],
    ],
  );
  const idle = evaluate({
    windows,
    now: NOW,
    fires: [],
    sessions: [session(2000)],
    tmpRoot: "C:/Temp",
  });
  assert.deepEqual(
    idle.map((x) => x.state),
    ["idle", "idle"],
  );
});

test("evaluate: fires from a temp folder (hook test runs) do not count", () => {
  const r = evaluate({
    windows: { stop: 60 },
    now: NOW,
    fires: [fire("stop", 5, path.join("C:/Temp", "stop-gates-abc"))],
    sessions: [session(5)],
    tmpRoot: "C:/Temp",
  });
  assert.equal(r[0].state, "STALE");
});

test("readFires reads the log and its .1 generation, skipping bad lines", () => {
  const f = path.join(tmp(), "fired.jsonl");
  fs.writeFileSync(`${f}.1`, `${JSON.stringify(fire("stop", 50))}\nnot json\n`);
  fs.writeFileSync(f, `${JSON.stringify(fire("ops-stop", 1))}\n`);
  assert.deepEqual(
    readFires(f).map((x) => x.hook),
    ["stop", "ops-stop"],
  );
  assert.deepEqual(readFires(path.join(tmp(), "none.jsonl")), []);
});

test("runHooksFresh: stale -> exit 1, one line, alert file written; fresh -> exit 0, alert removed", () => {
  const d = tmp();
  const log = path.join(d, "fired.jsonl");
  const statusDir = path.join(d, "status");
  const alert = path.join(d, "fleet", "hooks-stale-alert.txt");
  fs.mkdirSync(statusDir);
  statusFile(statusDir, "s1", 3, tree(true));
  fs.writeFileSync(path.join(statusDir, "s2.json.123.tmp"), "{"); // a writer's temp file is ignored
  const out = [];
  const opts = {
    log,
    statusDir,
    alert,
    now: NOW,
    print: (l) => out.push(l),
    windows: { stop: 60, "ops-stop": 60 },
  };
  fs.writeFileSync(log, `${JSON.stringify(fire("ops-stop", 2))}\n`);
  assert.equal(runHooksFresh(opts), 1);
  assert.equal(out.length, 1);
  assert.match(out[0], /^hooks-fresh: STALE stop \(0 fires in 60 min, 1 session active\); 1 fresh/);
  assert.match(fs.readFileSync(alert, "utf8"), /STALE stop/);
  fs.appendFileSync(log, `${JSON.stringify(fire("stop", 1))}\n`);
  assert.equal(runHooksFresh({ ...opts, print: (l) => out.push(l) }), 0);
  assert.match(out[1], /^hooks-fresh: 2 fresh, 0 idle/);
  assert.equal(fs.existsSync(alert), false);
});

test("R-841: a session on a tree without the fire log is not counted, and the line names it", () => {
  const d = tmp();
  const statusDir = path.join(d, "status");
  const alert = path.join(d, "fleet", "hooks-stale-alert.txt");
  fs.mkdirSync(statusDir);
  const old = tree(false); // e.g. the main checkout before this change: its hooks cannot record
  statusFile(statusDir, "old", 3, old);
  const out = [];
  const opts = {
    log: path.join(d, "fired.jsonl"),
    statusDir,
    alert,
    now: NOW,
    print: (l) => out.push(l),
    windows: { stop: 60, "start-load": 1440 },
  };
  assert.equal(runHooksFresh(opts), 0, out.join("\n"));
  assert.match(
    out[0],
    /^hooks-fresh: 0 fresh, 2 idle; 1 active session on a tree without the fire log \(not counted\): /,
  );
  assert.ok(out[0].includes(old.replace(/\\/g, "/")), out[0]);
  assert.equal(fs.existsSync(alert), false);
  // A session on a tree that can record, with no fire: STALE as before, and the uncounted one is still named.
  statusFile(statusDir, "new", 3, tree(true));
  assert.equal(runHooksFresh(opts), 1);
  assert.match(
    out[1],
    /^hooks-fresh: STALE stop \(0 fires in 60 min, 1 session active\), start-load/,
  );
  assert.match(out[1], /1 active session on a tree without the fire log \(not counted\)/);
  assert.match(fs.readFileSync(alert, "utf8"), /STALE stop/);
});

test("R-841: a status file with no cwd or worktree is not counted (its tree is unknown)", () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, "s.json"), JSON.stringify(session(3)));
  const r = evaluate({
    windows: { stop: 60 },
    now: NOW,
    fires: [],
    sessions: readSessions(d),
    tmpRoot: "C:/Temp",
  });
  assert.deepEqual([r[0].state, r[0].active, r[0].uncounted], ["idle", 0, 1]);
});

test("each of the eight hooks records its fire with its own name", () => {
  const files = {
    "check-git-hooks": "scripts/check-git-hooks.mjs",
    "orders-expiry": ".claude/hooks/orders-expiry.mjs",
    "start-load": ".claude/hooks/start-load.mjs",
    "assign-guard": ".claude/hooks/assign-guard.mjs",
    "start-gate": ".claude/hooks/start-gate.mjs",
    post_tool_use: ".claude/hooks/post_tool_use.mjs",
    stop: ".claude/hooks/stop.mjs",
    "ops-stop": ".claude/hooks/ops-stop.mjs",
  };
  for (const [hook, rel] of Object.entries(files)) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(
      src.includes(`recordFireOnExit("${hook}")`),
      `${rel} must call recordFireOnExit("${hook}")`,
    );
    assert.match(
      src,
      /import \{ recordFireOnExit \} from "(\.\.\/)*(\.\/)?(scripts\/)?lib\/hook-fired\.mjs";/,
      rel,
    );
  }
});

test("jobs.json runs hooks-fresh, and ops-health reads its alert file", () => {
  const jobs = JSON.parse(
    fs.readFileSync(path.join(ROOT, "scripts", "fleet", "jobs.json"), "utf8"),
  ).jobs;
  const job = jobs.find((j) => j.id === "hooks-fresh");
  assert.deepEqual(job?.command, ["node", "scripts/fleet/hooks-fresh.mjs"]);
  const health = jobs.find((j) => j.id === "ops-health");
  const alerts = health.command[health.command.indexOf("--alerts") + 1];
  assert.ok(
    alerts.split(",").some((a) => a.endsWith("/.routeflow/fleet/hooks-stale-alert.txt")),
    alerts,
  );
});
