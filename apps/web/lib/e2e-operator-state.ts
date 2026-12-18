/**
 * Keeps the Playwright operator storage state (`e2e/setup/.auth/operator.json`) signed in for a
 * whole run (B1528 / W-1526).
 *
 * WHY: the `setup` project mints that file ONCE, at the start of the run, and a dozen-plus
 * projects start every test from it. The access token in it lives 15 minutes
 * (`jwt.expiresIn`, apps/api/src/config/configuration.ts), and a refresh rotates the stored
 * refresh-token hash in place (auth.service.ts, B155). So once a project starts later than 15
 * minutes after setup, the FIRST test to use the file refreshes and kills the saved refresh token;
 * every later test's fresh browser context holds a dead one, is bounced to /login, and waits for a
 * table that never renders. The post-deploy run now reaches `[operator]` 27 minutes in (W-1519
 * stopped earlier specs eating the global timeout), which is how this showed up as twelve reds.
 *
 * HOW: the runner process (globalSetup) calls `startOperatorStateRefresher`. Every interval (default
 * 8 minutes, well inside the 15-minute TTL) it logs in once through the API and writes the two
 * fresh tokens into the SAME file. Workers read the file when they create each test's context, so
 * every context starts with a token that is at most one interval old and never needs a refresh.
 * One login per interval is far inside the login throttle (10 per 5 min per IP).
 *
 * Same fail-closed rule as the setup project (lib/e2e-setup-guard.ts): it logs in only for a target
 * `evaluateSetupTarget` accepts (local host, or GitHub Actions / a human's explicit opt-in, and an
 * approved test tenant). Anything else is skipped, never defaulted.
 */
import fs from "fs";
import { envInput, evaluateSetupTarget } from "./e2e-setup-guard";

export const OPERATOR_ACCESS_KEY = "rf:op:accessToken";
export const OPERATOR_REFRESH_KEY = "rf:op:refreshToken";

/** Re-mint every 8 minutes: comfortably inside the 15-minute access-token TTL. */
export const DEFAULT_REFRESH_INTERVAL_MS = 8 * 60_000;

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface RefreshOperatorStateInput {
  /** Absolute path of operator.json. */
  file: string;
  /** API service origin, no path (e.g. http://localhost:3000). */
  apiOrigin: string;
  tenantSlug: string;
  username: string;
  password: string;
  fetchImpl?: FetchLike;
}

interface StorageStateLike {
  origins?: Array<{ origin?: string; localStorage?: Array<{ name: string; value: string }> }>;
}

/**
 * Log in once and write the fresh tokens into the existing storage-state file (atomically, so a
 * worker reading mid-write never sees half a file). Returns "no-file" when setup has not written
 * the file yet; throws when the login is refused or the file has no operator entry to update.
 */
export async function refreshOperatorState(
  input: RefreshOperatorStateInput,
): Promise<"refreshed" | "no-file"> {
  if (!fs.existsSync(input.file)) return "no-file";
  const state = JSON.parse(fs.readFileSync(input.file, "utf8")) as StorageStateLike;
  const doFetch = input.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const res = await doFetch(`${input.apiOrigin}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-slug": input.tenantSlug },
    body: JSON.stringify({ username: input.username, password: input.password }),
  });
  if (!res.ok) throw new Error(`operator re-mint: login refused with HTTP ${res.status}`);
  const body = (await res.json()) as { accessToken?: string; refreshToken?: string };
  if (!body.accessToken || !body.refreshToken) {
    throw new Error("operator re-mint: login response carried no token pair");
  }
  let patched = false;
  for (const origin of state.origins ?? []) {
    const items = origin.localStorage ?? [];
    const access = items.find((e) => e.name === OPERATOR_ACCESS_KEY);
    const refresh = items.find((e) => e.name === OPERATOR_REFRESH_KEY);
    if (!access || !refresh) continue;
    access.value = body.accessToken;
    refresh.value = body.refreshToken;
    patched = true;
  }
  if (!patched) throw new Error(`operator re-mint: ${input.file} has no ${OPERATOR_ACCESS_KEY}`);
  const tmp = `${input.file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, input.file);
  return "refreshed";
}

export interface StartRefresherInput extends Omit<RefreshOperatorStateInput, "tenantSlug"> {
  intervalMs?: number;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

/**
 * Start the timer. Returns a stop function. A no-op (never a login) when the setup guard refuses
 * the target. A failed tick is logged and the previous tokens stay in place.
 */
export function startOperatorStateRefresher(input: StartRefresherInput): () => void {
  const log = input.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const target = evaluateSetupTarget(envInput(input.env ?? process.env));
  if (!target.ok) {
    log("[global setup] operator state refresher not started: setup guard refused the target.");
    return () => undefined;
  }
  const timer: ReturnType<typeof setInterval> = setInterval(() => {
    refreshOperatorState({ ...input, tenantSlug: target.tenantSlug })
      .then((r) => log(`[operator state] re-mint ${r}`))
      .catch((e: unknown) =>
        log(`[operator state] re-mint FAILED, keeping old tokens: ${String(e)}`),
      );
  }, input.intervalMs ?? DEFAULT_REFRESH_INTERVAL_MS);
  // Never keep the runner alive on this alone.
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
