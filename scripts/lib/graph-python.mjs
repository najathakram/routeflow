// graph-python.mjs: find graphify's own interpreter (graph.mjs and graph-refresh.mjs use it).
// Its own file so scripts/fleet/graph-job.test.mjs can test it without importing graph.mjs and everything
// graph.mjs reads (the CI path filter follows imports).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";

const core = createRequire(import.meta.url)("./graph-core.cjs");

function run(cmd, args, opts = {}) {
  try {
    execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      ...opts,
    });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

function whichGraphify() {
  try {
    return (
      execFileSync("which", ["graphify"], { encoding: "utf8", timeout: 10_000 }).trim() || null
    );
  } catch {
    return null;
  }
}

/** One probe of a candidate interpreter: can it import graphify's own modules (isolated mode, 30 s)? */
export function pythonProbe(py, timeoutMs = 30_000) {
  return run(py, ["-I", "-c", "import graphify.affected"], { timeout: timeoutMs }).ok;
}

const PROBE_TRIES = 3;
const PROBE_NAP_MS = 2_000;
const PROBE_TIMEOUT_MS = 30_000;
/**
 * For the unattended refresh job: a box at 98% CPU made three 30 s probes all time out (12-02 12:11Z), the
 * alert said "python not found" and the next try was two hours away. The job is not in a hurry, so it probes
 * five times, 90 s each, with a 15 s nap. Interactive graph.mjs keeps the quick default.
 */
export const PATIENT = { tries: 5, napMs: 15_000, timeoutMs: 90_000 };
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * graphify's own interpreter: GRAPHIFY_PY, the pipx / uv venv, or the `graphify` launcher's shebang.
 * Each candidate that exists is probed up to PROBE_TRIES times with a nap between: on a loaded Windows box a
 * spawn can fail once (0xC0000142) and the python is fine on the next try. A single failed probe used to read
 * as "graphify python not found", which wrote an alert and kept ops-health red for an hour (12-02 03:19Z).
 * deps = { exists, probe, sleep, tries, napMs, timeoutMs } (tests, and PATIENT for the refresh job).
 */
export function findPython(env = process.env, deps = {}) {
  const exists = deps.exists || fs.existsSync;
  const probe = deps.probe || pythonProbe;
  const sleep = deps.sleep || nap;
  const tries = deps.tries ?? PROBE_TRIES;
  const napMs = deps.napMs ?? PROBE_NAP_MS;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const cands = core.pythonCandidates({ env, home: os.homedir(), platform: process.platform });
  if (process.platform !== "win32") {
    const which = whichGraphify();
    if (which) {
      try {
        const first = fs.readFileSync(which, "utf8").split("\n", 1)[0];
        const py = core.pythonFromShebang(first);
        if (py) cands.push(py);
      } catch {
        /* binary launcher: fall through */
      }
    }
  }
  for (const py of cands) {
    if (!exists(py)) continue;
    for (let i = 0; i < tries; i++) {
      if (probe(py, timeoutMs)) return py;
      if (i < tries - 1) sleep(napMs);
    }
  }
  return null;
}
