// One line per hook fire, so a hook that is silent when healthy can still prove it ran (owner 11-29: every routine
// needs an enforcer or a visible freshness number; infra finalize 12-02 found 8 hooks with no log).
//
//   ~/.routeflow/hooks/fired.jsonl   {"hook","at","outcome","cwd"} per fire; RF_HOOKS_FIRED_LOG moves it, =off stops it
//
// Never throws and never blocks: every failure is swallowed (a hook's own job matters more than its fire line). Past
// FIRED_MAX_BYTES the log rotates to <log>.1 (one generation kept). CI runs record nothing. scripts/fleet/hooks-fresh.mjs
// reads it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FIRED_MAX_BYTES = 1024 * 1024;

/** The fire log for this env: RF_HOOKS_FIRED_LOG, else ~/.routeflow/hooks/fired.jsonl. */
export function firedLogPath(env = process.env, home = os.homedir()) {
  return env.RF_HOOKS_FIRED_LOG || path.join(home, ".routeflow", "hooks", "fired.jsonl");
}

/** A hook's exit code as an outcome: 0 ok, 2 block (Claude Code's refusal code), anything else named. */
export const outcomeOf = (code) => (!code ? "ok" : code === 2 ? "block" : `exit ${code}`);

/** Append one fire line. True when written; false when skipped (CI, off) or anything failed. Never throws. */
export function appendFire(
  hook,
  outcome,
  { env = process.env, now = Date.now, maxBytes = FIRED_MAX_BYTES, cwd = process.cwd() } = {},
) {
  try {
    if (env.CI || env.RF_HOOKS_FIRED_LOG === "off") return false;
    const file = firedLogPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      /* no log yet */
    }
    if (size >= maxBytes) fs.renameSync(file, `${file}.1`);
    const line = { hook, at: new Date(now()).toISOString(), outcome, cwd };
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Call once at a hook's entry: on process exit, one fire line with the exit outcome. Never throws. */
export function recordFireOnExit(hook, { onExit = (fn) => process.on("exit", fn), ...opts } = {}) {
  try {
    onExit((code) => appendFire(hook, outcomeOf(code ?? process.exitCode), opts));
  } catch {
    /* never block the hook */
  }
}
