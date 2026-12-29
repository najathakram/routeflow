// The api type ratchet peaks near 3 GB (12 GB heap cap), so it must queue behind the machine-wide heavy slot like every other
// heavy job (2026-11-24: it ran outside the slot and pushed memory over the cap). It must NOT take a second slot when it already
// runs inside one (the pre-push verify exports RF_HEAVY_SLOT_TOKEN), and CI / RF_HEAVY_SLOT=off never use a slot.
import {
  LOCK_BUSY_EXIT_CODE,
  OWN_SLOT_ENV,
  needsGate,
  typecheckLockHeld,
} from "../../../../scripts/lib/api-typecheck-gate.mjs";

export const RATCHET_SLOT_LABEL = "api-ratchet";

/** True when this process should wrap itself in a heavy slot: not CI, not switched off, not already inside a held slot. */
export function needsHeavySlot(env = process.env) {
  return !env.CI && env.RF_HEAVY_SLOT !== "off" && !env.RF_HEAVY_SLOT_TOKEN;
}

/**
 * The ratchet's own-slot path: wait (for another check's lock and the free-RAM floor) while holding nothing, THEN take the
 * slot and run the child. Waiting inside the slot starved every queued job (Mac 12-02). A child that finds the lock taken
 * gives the slot back and the wait starts again, after a random 1-2 s. So does one still in the line when another check
 * runs (its ticket goes, so no waiter of any version stands behind it). Its place is always that of its first start
 * (W-3563: 56 of 90 turns were lost and went to the back). Returns the exit code; a failed wait logs its reason and
 * takes no slot.
 */
export async function runInOwnSlot({
  env = process.env,
  waitBeforeSlot,
  withSlot,
  runChild,
  log = (line) => console.error(line),
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const start = now();
  const anotherRuns = new Error("api-typecheck: another API type check runs");
  // A ratchet that just got its slot counts before its child has the lock.
  const leaveLine = (holders) => {
    const starting = needsGate(env) && holders.some((h) => h.entry.label === RATCHET_SLOT_LABEL);
    if (starting || typecheckLockHeld(env)) throw anotherRuns;
  };
  for (;;) {
    const ready = await waitBeforeSlot({ env, start });
    if (!ready.ok) {
      log(ready.reason);
      return ready.code;
    }
    const code = await withSlot({ label: RATCHET_SLOT_LABEL, queuedAt: start, leaveLine }, () =>
      runChild({ [OWN_SLOT_ENV]: "1" }),
    ).catch((e) => {
      if (e !== anotherRuns) throw e;
      return LOCK_BUSY_EXIT_CODE;
    });
    if (code !== LOCK_BUSY_EXIT_CODE) return code;
    await sleep(1000 + Math.random() * 1000);
  }
}
