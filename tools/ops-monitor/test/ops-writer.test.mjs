// ops-writer: the fleet scheduler keeps the one --views writer running, on current code.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decide,
  healthProblem,
  parseWriters,
  superviseOnce,
  startServer,
} from "../bin/ops-writer.mjs";

const NOW = Date.parse("2026-12-01T09:00:00Z");
const MAX = 180_000;
const fresh = { ok: true, generatedAt: new Date(NOW - 20_000).toISOString(), sources: { a: true } };

test("healthProblem: unreachable, old snapshot, missing time and a failing source are problems", () => {
  assert.equal(healthProblem(fresh, NOW, MAX), null);
  assert.match(healthProblem(null, NOW, MAX), /unreachable/);
  assert.match(
    healthProblem({ ...fresh, generatedAt: new Date(NOW - 600_000).toISOString() }, NOW, MAX),
    /snapshot 10 min old/,
  );
  assert.match(healthProblem({ ok: true, sources: {} }, NOW, MAX), /no snapshot yet/);
  assert.match(
    healthProblem({ ...fresh, sources: { github: true, specs: false } }, NOW, MAX),
    /source down: specs/,
  );
});

test("decide: a down writer is started; one of ours that stopped answering is restarted", () => {
  assert.deepEqual(
    pick(decide({ health: null, now: NOW, maxAgeMs: MAX, ours: false, changed: null })),
    ["start", false],
  );
  assert.deepEqual(
    pick(decide({ health: null, now: NOW, maxAgeMs: MAX, ours: true, changed: false })),
    ["restart", false],
  );
});

test("decide: healthy and ours restarts only when the ops code changed; never touches a hand-started one", () => {
  const base = { health: fresh, now: NOW, maxAgeMs: MAX };
  assert.deepEqual(pick(decide({ ...base, ours: true, changed: true })), ["restart", true]);
  assert.deepEqual(pick(decide({ ...base, ours: true, changed: false })), ["none", true]);
  assert.deepEqual(pick(decide({ ...base, ours: true, changed: null })), ["none", true]);
  const hand = decide({ ...base, ours: false, changed: true });
  assert.deepEqual(pick(hand), ["none", true]);
  assert.match(hand.line, /not started by the scheduler/);
});

test("decide: up but stale is RED; ours is restarted only past 4x the limit", () => {
  const stale = (ms) => ({ ...fresh, generatedAt: new Date(NOW - ms).toISOString() });
  assert.deepEqual(
    pick(decide({ health: stale(300_000), now: NOW, maxAgeMs: MAX, ours: true, changed: false })),
    ["none", false],
  );
  assert.deepEqual(
    pick(decide({ health: stale(800_000), now: NOW, maxAgeMs: MAX, ours: true, changed: false })),
    ["restart", false],
  );
  assert.deepEqual(
    pick(decide({ health: stale(800_000), now: NOW, maxAgeMs: MAX, ours: false, changed: null })),
    ["none", false],
  );
});

function pick(d) {
  return [d.action, d.ok];
}

function fakes(over = {}) {
  const calls = [];
  const deps = {
    now: () => NOW,
    machine: "windows",
    head: "b".repeat(40),
    health: async () => fresh,
    readRecord: () => null,
    writeRecord: (r) => calls.push(["record", r]),
    commandLine: () => null,
    codeChanged: () => null,
    kill: (pid) => calls.push(["kill", pid]),
    waitDown: async () => true,
    sleep: async () => {},
    start: () => {
      calls.push(["start"]);
      return 4242;
    },
    ...over,
  };
  return { deps, calls };
}

test("superviseOnce: another machine does nothing", async () => {
  const { deps, calls } = fakes({ machine: "laptop", health: async () => null });
  const r = await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
  assert.equal(r.ok, true);
  assert.match(r.line, /not the writer machine/);
  assert.deepEqual(calls, []);
});

test("superviseOnce: down -> starts and records pid + serving sha", async () => {
  const { deps, calls } = fakes({ health: async () => null });
  const r = await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
  assert.equal(r.ok, false);
  assert.match(r.line, /started pid 4242/);
  const rec = calls.find((c) => c[0] === "record")[1];
  assert.equal(rec.pid, 4242);
  assert.equal(rec.sha, "b".repeat(40));
});

test("superviseOnce: ours (pid's command line is our server) + code changed -> kill, then start", async () => {
  const { deps, calls } = fakes({
    readRecord: () => ({ pid: 77, sha: "a".repeat(40) }),
    commandLine: (pid) => (pid === 77 ? "node C:/x/tools/ops-monitor/server.mjs --views" : null),
    codeChanged: (from, to) => from === "a".repeat(40) && to === "b".repeat(40),
  });
  const r = await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["kill", "start", "record"],
  );
  assert.equal(calls[0][1], 77);
});

test("superviseOnce: a recorded pid now owned by another program is never killed", async () => {
  const { deps, calls } = fakes({
    readRecord: () => ({ pid: 77, sha: "a".repeat(40) }),
    commandLine: () => "C:/Windows/notepad.exe",
    codeChanged: () => true,
  });
  await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
  assert.equal(
    calls.some((c) => c[0] === "kill"),
    false,
  );
});

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitLog(file, text, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; sleep(100))
    if (existsSync(file) && readFileSync(file, "utf8").includes(text)) return true;
  return false;
}

test("startServer: the detached writer never holds the job's stdio (the job returns at once)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-writer-"));
  try {
    const server = join(dir, "server.mjs");
    writeFileSync(
      server,
      'console.log("up " + process.argv.slice(2).join(" "));\n' +
        'setTimeout(() => console.log("bye"), 1500);\n',
    );
    const log = join(dir, "writer.log");
    const script = `import { startServer } from ${JSON.stringify(
      new URL("../bin/ops-writer.mjs", import.meta.url).href,
    )}; console.log(startServer({ server: ${JSON.stringify(server)}, cwd: ${JSON.stringify(
      dir,
    )}, log: ${JSON.stringify(log)} }));`;
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Date.now() - t0 < 1400, "returned before the 1.5 s server exits");
    assert.match(r.stdout.trim(), /^\d+$/);
    assert.ok(waitLog(log, "bye"), "the detached server ran on and wrote to the log");
    assert.match(readFileSync(log, "utf8"), /up --views/);
  } finally {
    // the detached child holds its cwd and log until it exits (Windows): wait for its last line
    waitLog(join(dir, "writer.log"), "bye");
    sleep(300);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("module exports startServer", () => assert.equal(typeof startServer, "function"));

test("superviseOnce: one missed health check is retried; a writer that answers the retry is left alone", async () => {
  let n = 0;
  const { deps, calls } = fakes({
    health: async () => (n++ === 0 ? null : fresh),
    sleep: async (ms) => calls.push(["sleep", ms]),
  });
  const r = await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
  assert.equal(n, 2);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["sleep"],
  );
  assert.equal(r.ok, true);
  assert.match(r.line, /missed one health check/);
});

test("superviseOnce: two missed health checks in a row -> ours is restarted", async () => {
  let n = 0;
  const { deps, calls } = fakes({
    health: async () => (n++, null),
    sleep: async () => {},
    readRecord: () => ({ pid: 77, sha: "b".repeat(40) }),
    commandLine: () => "node C:/x/tools/ops-monitor/server.mjs --views",
  });
  const r = await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
  assert.equal(n, 2);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["kill", "start", "record"],
  );
  assert.equal(r.ok, false);
});

test("superviseOnce: the store-lock check's line is reported with the pass", async () => {
  const { deps } = fakes({ clearStoreLock: () => "cleared a stale store index.lock (20 min old)" });
  const r = await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
  assert.equal(r.ok, true);
  assert.match(r.line, /writer up.*; cleared a stale store index\.lock \(20 min old\)/);
});

// 12-02 07:31Z: a hung writer stops answering health at once, so "health gone" proved nothing and a
// second writer started beside the still-running old one. The restart waits for the old pid itself.
test("superviseOnce: a restart waits for the old pid to exit, and a pid that will not stop blocks the start", async () => {
  const waited = [];
  const ours = {
    readRecord: () => ({ pid: 77, sha: "a".repeat(40) }),
    commandLine: () => "node C:/x/tools/ops-monitor/server.mjs --views",
    health: async () => null,
  };
  const ok = fakes({ ...ours, waitDown: async (pid) => (waited.push(pid), true) });
  await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, ok.deps);
  assert.deepEqual(waited, [77], "waitDown is told which pid must exit");
  const stuck = fakes({ ...ours, waitDown: async () => false });
  const r = await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, stuck.deps);
  assert.equal(r.ok, false);
  assert.match(r.line, /old pid 77 did not stop/);
  assert.deepEqual(
    stuck.calls.map((c) => c[0]),
    ["kill"],
    "no second writer is started",
  );
});

const STRAY = [{ pid: 91, cmd: "node C:/x/tools/ops-monitor/server.mjs --views" }];
const sup = (over) => superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, over.deps);

test("superviseOnce: a writer we did not start whose /api/snapshot fails twice is killed and replaced", async () => {
  const f = fakes({ findWriters: () => STRAY, snapshot: async () => false });
  const r = await sup(f);
  assert.deepEqual(
    f.calls.map((c) => c[0]),
    ["kill", "start", "record"],
  );
  assert.equal(f.calls[0][1], 91);
  assert.match(r.line, /replaced hung writer pid 91/);
});
test("superviseOnce: one failed snapshot that answers the retry, or a healthy one, is left alone", async () => {
  let n = 0;
  const once = fakes({ findWriters: () => STRAY, snapshot: async () => ++n > 1 });
  await sup(once);
  assert.deepEqual(once.calls, []);
  const ok = fakes({ findWriters: () => STRAY, snapshot: async () => true });
  await sup(ok);
  assert.deepEqual(ok.calls, []);
});
test("superviseOnce: with no stranger writer, nothing is killed on a snapshot failure", async () => {
  const f = fakes({ findWriters: () => [], snapshot: async () => false });
  await sup(f);
  assert.deepEqual(f.calls, []);
});

test("superviseOnce: a stray that will not exit is RED and no second writer is started (L1)", async () => {
  const f = fakes({
    findWriters: () => STRAY,
    snapshot: async () => false,
    waitDown: async () => false,
  });
  const r = await sup(f);
  assert.equal(r.ok, false);
  assert.match(r.line, /hung writer pid 91 did not stop/);
  assert.ok(!f.calls.some((c) => c[0] === "start"));
});
test("parseWriters: only --views writers on this port, never our own pid (L2)", () => {
  const out = [
    "91|node C:/x/tools/ops-monitor/server.mjs --views",
    "92|node C:/x/tools/ops-monitor/server.mjs --views --port 5000",
    "93|node C:/x/tools/ops-monitor/server.mjs --views --port=4317",
    "94|node C:/x/tools/ops-monitor/server.mjs",
    "95|node other.js --views",
    "96|node C:/x/tools/ops-monitor/server.mjs --views",
  ].join(String.fromCharCode(10));
  assert.deepEqual(
    parseWriters(out, "4317", 96).map((w) => w.pid),
    [91, 93],
  );
});

const SERVER = "C:/current/tools/ops-monitor/server.mjs";
const adopted = (cmd) =>
  fakes({
    server: SERVER,
    readRecord: () => ({ pid: 26832, sha: "a".repeat(40) }), // a dead pid: the writer was hand-started
    readSeat: () => ({ pid: 88, startedAt: "2026-12-23T02:21:00Z" }),
    commandLine: (pid) => (pid === 88 ? cmd : null),
    servingSha: async () => "a".repeat(40),
    codeChanged: () => true,
  });

test("superviseOnce: the live writer running this server.mjs is ours and restarts on new code", async () => {
  const { deps, calls } = adopted(String.raw`node C:\current\tools\ops-monitor\server.mjs --views`);
  await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["kill", "start", "record"],
  );
  assert.equal(calls[0][1], 88);
});

test("superviseOnce: a writer from another tree, port or program is never stopped", async () => {
  for (const cmd of [
    "node C:/other/tools/ops-monitor/server.mjs --views",
    `node ${SERVER} --views --port 5000`,
    "notepad.exe",
  ]) {
    const { deps, calls } = adopted(cmd);
    await superviseOnce({ writerMachine: "windows", maxAgeMs: MAX }, deps);
    assert.deepEqual(calls, [], cmd);
  }
});
