#!/usr/bin/env node
// Supervisor for the single `--views` writer (auto-status, register sync, intake pull, views).
// The fleet scheduler runs it every 5 minutes from the ops tree (the scheduler checkout, which
// runner-refresh fast-forwards to origin/master), so the writer always runs current code:
//
//   down (health unreachable)              start it (RED for this run, so a crash loop shows)
//   ours and no longer answering           restart it
//   up, ours, tools/ops-monitor changed    restart it on the new code
//   up but the snapshot is old or a source is down   RED; ours past 4x the limit is restarted
//   up and started by hand                 leave it alone (never kill what we did not start)
//
// "Down" means two health misses 15 s apart, never one. Each pass also clears a stale specs-store
// index.lock (lib/store-lock.mjs) and notes it in <opsHome>/store-lock.txt for ops-health.
//
// "Ours" = the pid recorded in <opsHome>/writer-pid.json whose command line is still our
// server.mjs --views, or the live writer holding <opsHome>/views-writer.json whose command line is
// this tree's server.mjs --views (pid reuse is never killed). One line out; exit 0 = ok, 1 = red.
// usage: ops-writer.mjs --machine <ops machine id> [--url http://127.0.0.1:4317] [--max-age-sec 180]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, loadConfig, machineId, opsHome, specsDir } from "../lib/config.mjs";
import { clearStaleStoreLock } from "../lib/store-lock.mjs";

const LOG_MAX_BYTES = 5 * 1024 * 1024;

/** Why the health answer is not good (null when it is). */
export function healthProblem(health, now, maxAgeMs) {
  if (!health) return "unreachable";
  const gen = Date.parse(health.generatedAt ?? "");
  if (!Number.isFinite(gen)) return "no snapshot yet";
  if (now - gen > maxAgeMs) return `snapshot ${Math.round((now - gen) / 60_000)} min old`;
  const down = Object.entries(health.sources ?? {})
    .filter(([, ok]) => ok !== true)
    .map(([k]) => k);
  return down.length ? `source down: ${down.join(", ")}` : null;
}

/** A writer started on a non-default --port is another instance, never ours to kill when :port fails. */
function onPort(cmd, port) {
  const own = /--port[= ](\d+)/.exec(cmd);
  return !own || own[1] === String(port);
}

/** Is `cmd` a `--views` writer of exactly this server.mjs file (any slash style or letter case)? */
function runsServer(cmd, server, port) {
  if (!onPort(cmd, port)) return false;
  const plain = (s) => String(s).replace(/\\/g, "/").toLowerCase();
  return Boolean(server) && plain(cmd).includes(plain(server)) && /--views/.test(cmd);
}

/** Pure: { action: "none" | "start" | "restart", ok, line }. */
export function decide({ health, now, maxAgeMs, ours, changed }) {
  const problem = healthProblem(health, now, maxAgeMs);
  if (problem === "unreachable")
    return ours
      ? { action: "restart", ok: false, line: "writer stopped answering; restarting it" }
      : { action: "start", ok: false, line: "writer was down; starting it" };
  if (problem) {
    const gen = Date.parse(health.generatedAt ?? "");
    const wedged = ours && (!Number.isFinite(gen) || now - gen > 4 * maxAgeMs);
    return wedged
      ? { action: "restart", ok: false, line: `writer up but ${problem}; restarting it` }
      : { action: "none", ok: false, line: `writer up but ${problem}` };
  }
  if (!ours) return { action: "none", ok: true, line: "writer up (not started by the scheduler)" };
  return changed === true
    ? { action: "restart", ok: true, line: "writer up; ops code changed, restarting on it" }
    : { action: "none", ok: true, line: "writer up on current code" };
}

/** One pass. Every effect goes through `deps` (tests pass fakes). */
export async function superviseOnce({ writerMachine, maxAgeMs, retryMs = 15_000 }, deps) {
  if (deps.machine !== writerMachine)
    return {
      ok: true,
      line: `not the writer machine (${deps.machine}; writer is ${writerMachine})`,
    };
  const now = deps.now();
  let record = deps.readRecord();
  const cmd = record?.pid ? deps.commandLine(record.pid) : null;
  let ours = Boolean(cmd && /ops-monitor[\\/]server\.mjs/.test(cmd) && /--views/.test(cmd));
  // Started by hand (or the record is stale): the writer holding the seat is ours too when it runs
  // this very server.mjs, so new code reaches it. The commit it serves stands for the recorded one.
  const seat = ours ? null : deps.readSeat?.();
  const seated = seat?.pid ? deps.commandLine(seat.pid) : null;
  if (seated && runsServer(seated, deps.server, deps.port ?? 4317)) {
    record = { pid: seat.pid, sha: await deps.servingSha() };
    ours = true;
  }
  const changed = ours && record.sha ? deps.codeChanged(record.sha, deps.head) : null;
  const lockLine = deps.clearStoreLock ? deps.clearStoreLock() : null;
  const tell = (r) => {
    const line = [r.line, replaced && `replaced hung writer pid ${replaced}`, lockLine].filter(
      Boolean,
    );
    return { ...r, line: line.join("; ") };
  };
  // A --views writer we did not start whose /api/snapshot fails twice is hung (one sat 10 min on 12-05): kill it and replace it.
  let replaced = null;
  if (!ours && deps.findWriters && deps.snapshot) {
    const strays = deps.findWriters();
    if (
      strays.length &&
      !(await deps.snapshot()) &&
      (await deps.sleep(retryMs), !(await deps.snapshot()))
    ) {
      for (const s of strays) {
        deps.kill(s.pid);
        // a stray that will not exit still holds the port: never start a second writer beside it
        if (!(await deps.waitDown(s.pid)))
          return { ok: false, line: `hung writer pid ${s.pid} did not stop` };
      }
      replaced = strays.map((s) => s.pid).join(",");
    }
  }
  // one 5 s miss is not "down": a busy writer (a long sync) can miss one; act on two in a row
  let health = replaced ? null : await deps.health();
  let missedOnce = false;
  if (!health && !replaced) {
    await deps.sleep(retryMs);
    health = await deps.health();
    missedOnce = Boolean(health);
  }
  const d = decide({ health, now, maxAgeMs, ours, changed });
  if (d.action === "none")
    return tell(
      missedOnce ? { ...d, line: `${d.line} (missed one health check; answered the retry)` } : d,
    );
  if (d.action === "restart") {
    deps.kill(record.pid);
    if (!(await deps.waitDown(record.pid)))
      return tell({ ok: false, line: `${d.line}; old pid ${record.pid} did not stop` });
  }
  const pid = deps.start();
  if (!pid) return tell({ ok: false, line: `${d.line}; start failed` });
  deps.writeRecord({ pid, sha: deps.head, startedAt: new Date(now).toISOString() });
  return tell({
    ok: d.ok,
    line: `${d.line}; started pid ${pid} at ${String(deps.head).slice(0, 10)}`,
  });
}

/** Starts `node <server> --views` detached, output to `log`; returns the pid (0 on failure). */
export function startServer({ server, cwd, log }) {
  mkdirSync(dirname(log), { recursive: true });
  try {
    if (statSync(log).size > LOG_MAX_BYTES) renameSync(log, `${log}.1`);
  } catch {
    // no log yet
  }
  const fd = openSync(log, "a");
  try {
    const child = spawn(process.execPath, [server, "--views"], {
      cwd,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
    child.on("error", () => {});
    child.unref();
    return child.pid ?? 0;
  } catch {
    return 0;
  } finally {
    closeSync(fd);
  }
}

function pidAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function commandLine(pid) {
  const opts = { encoding: "utf8", timeout: 20_000, windowsHide: true };
  const r =
    process.platform === "win32"
      ? spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`,
          ],
          opts,
        )
      : spawnSync("ps", ["-o", "command=", "-p", String(pid)], opts);
  return r.status === 0 ? (r.stdout || "").trim() || null : null;
}

const gitOut = (args) =>
  execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 }).trim();

async function fetchOk(url, ms) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(ms) })).ok;
  } catch {
    return false;
  }
}

/** Every running `ops-monitor/server.mjs --views` (ours or not), other than this process: [{ pid, cmd }]. */
function listWriters(port) {
  const opts = { encoding: "utf8", timeout: 20_000, windowsHide: true };
  const r =
    process.platform === "win32"
      ? spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }',
          ],
          opts,
        )
      : spawnSync("ps", ["-eo", "pid=,args="], opts);
  return r.status === 0 ? parseWriters(r.stdout || "", port, process.pid) : [];
}

/** Pure: the `--views` writers in a process listing (pid|args or pid args per line), minus selfPid and any on another port. */
export function parseWriters(stdout, port, selfPid) {
  return stdout
    .split(String.fromCharCode(10))
    .map((l) => /^\s*(\d+)[|\s]\s*(.*)$/.exec(l))
    .filter((m) => m && /ops-monitor[\\/]server\.mjs/.test(m[2]) && /--views/.test(m[2]))
    .filter((m) => onPort(m[2], port))
    .map((m) => ({ pid: Number(m[1]), cmd: m[2].trim() }))
    .filter((w) => w.pid !== selfPid);
}

async function fetchHealth(url) {
  try {
    const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(5000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

function flags(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++)
    if (argv[i].startsWith("--")) o[argv[i].slice(2)] = argv[i + 1];
  return o;
}

export async function main(argv = process.argv.slice(2)) {
  const o = flags(argv);
  const url = o.url ?? "http://127.0.0.1:4317";
  const home = opsHome();
  const recordFile = join(home, "writer-pid.json");
  const server = join(REPO_ROOT, "tools", "ops-monitor", "server.mjs");
  const readJson = (file) => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const port = new URL(url).port || "4317";
  const deps = {
    server,
    port,
    readSeat: () => readJson(join(home, "views-writer.json")),
    servingSha: async () => {
      try {
        const r = await fetch(`${url}/api/snapshot`, { signal: AbortSignal.timeout(8000) });
        return r.ok ? ((await r.json()).serving?.commit ?? null) : null;
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
    machine: machineId(loadConfig()),
    head: gitOut(["rev-parse", "HEAD"]),
    health: () => fetchHealth(url),
    snapshot: () => fetchOk(`${url}/api/snapshot`, 8000),
    findWriters: () => listWriters(port),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    clearStoreLock: () =>
      clearStaleStoreLock({ dir: specsDir(), note: join(home, "store-lock.txt") }),
    readRecord: () => readJson(recordFile),
    writeRecord: (r) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(`${recordFile}.tmp`, `${JSON.stringify({ ...r, tree: REPO_ROOT }, null, 2)}\n`);
      renameSync(`${recordFile}.tmp`, recordFile);
    },
    commandLine,
    codeChanged: (from, to) => {
      try {
        execFileSync("git", ["diff", "--quiet", from, to, "--", "tools/ops-monitor"], {
          cwd: REPO_ROOT,
          timeout: 30_000,
        });
        return false;
      } catch (e) {
        return e.status === 1 ? true : null; // 1 = differs; anything else = unknown, no restart
      }
    },
    kill: (pid) => {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    },
    // down = health gone AND the old pid exited: a hung writer stops answering long before it
    // exits, and starting beside it put two writers on one specs clone (12-02 07:31Z)
    waitDown: async (pid) => {
      for (let i = 0; i < 20; i++) {
        if (!(await fetchHealth(url)) && !pidAlive(pid)) return true;
        await new Promise((r) => setTimeout(r, 500));
      }
      return false;
    },
    start: () =>
      startServer({
        server,
        cwd: REPO_ROOT,
        log: join(home, "writer.log"),
      }),
  };
  const r = await superviseOnce(
    { writerMachine: o.machine, maxAgeMs: Number(o["max-age-sec"] ?? 180) * 1000 },
    deps,
  );
  console.log(`${r.ok ? "OK" : "RED"} ops-writer: ${r.line}`);
  return r.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
