// The api type ratchet peaks near 3 GB (12 GB heap cap), so it must queue behind the machine-wide heavy slot like every other
// heavy job (2026-11-24: it ran outside the slot and pushed memory over the cap). It must NOT take a second slot when it already
// runs inside one (the pre-push verify exports RF_HEAVY_SLOT_TOKEN), and CI / RF_HEAVY_SLOT=off never use a slot.
export const RATCHET_SLOT_LABEL = "api-ratchet";

/** True when this process should wrap itself in a heavy slot: not CI, not switched off, not already inside a held slot. */
export function needsHeavySlot(env = process.env) {
  return !env.CI && env.RF_HEAVY_SLOT !== "off" && !env.RF_HEAVY_SLOT_TOKEN;
}

/**
 * The ratchet's own-slot path: wait (for another check's lock and the free-RAM floor) while holding nothing, THEN take the
 * slot and run the child. Waiting inside the slot starved every queued job (Mac 12-02). Returns the exit code;
 * a failed wait logs its reason and takes no slot.
 */
export async function runInOwnSlot({
  env = process.env,
  waitBeforeSlot,
  withSlot,
  runChild,
  log = (line) => console.error(line),
}) {
  const ready = await waitBeforeSlot({ env });
  if (!ready.ok) {
    log(ready.reason);
    return ready.code;
  }
  return withSlot({ label: RATCHET_SLOT_LABEL }, runChild);
}
