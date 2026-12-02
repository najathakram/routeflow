// LT-5 rows 17-18: the run knobs playwright.config.ts reads from the environment.
//
//   E2E_WORKERS             1-4 (default: 1 on CI, 2 locally). A sharded run (--shard=i/n) uses 2.
//   E2E_RETRIES             0-3 (default 2: Railway cold starts).
//   E2E_TRACE               "retain-on-failure" (default) or "on-first-retry".
//   E2E_INCLUDE_QUARANTINE  "1" runs @quarantine titles too (the nightly run); otherwise the gate skips them.
//
// A value outside its range falls back to the default, so a typo never means 0 workers. The quarantine register
// (e2e/quarantine.json, checked by scripts/e2e-quarantine.mjs) lists every @quarantine title with a 14-day expiry.
export const QUARANTINE_TAG = "@quarantine";

type Trace = "retain-on-failure" | "on-first-retry";

export interface E2eRunOptions {
  workers: number;
  retries: number;
  trace: Trace;
  grepInvert: RegExp | undefined;
}

function intIn(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return fallback;
  const n = Number(raw);
  return n >= min && n <= max ? n : fallback;
}

export function e2eRunOptions(env: Record<string, string | undefined>): E2eRunOptions {
  const ci = !!env.CI;
  const trace: Trace = env.E2E_TRACE === "on-first-retry" ? "on-first-retry" : "retain-on-failure";
  return {
    workers: intIn(env.E2E_WORKERS, 1, 4, ci ? 1 : 2),
    retries: intIn(env.E2E_RETRIES, 0, 3, 2),
    trace,
    grepInvert: env.E2E_INCLUDE_QUARANTINE === "1" ? undefined : /@quarantine/,
  };
}
