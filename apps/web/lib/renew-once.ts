import { requireToken } from "./refresh-no-answer";

/** A caller waits this long, then hears "no answer" (W-2749). The request stays open: the server may already have renewed. */
export const RENEW_TIMEOUT_MS = 30_000;

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

/** A session token's payload, even if expired; null if unreadable. */
export function tokenClaims(
  token: string | null,
): { sub?: string; username?: string; tenantId?: string | null; tenantSlug?: string } | null {
  try {
    const part = token!.split(".")[1]!;
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return null;
  }
}

/** False only when both tokens name a person and it isn't the same one. */
export function sameUser(a: string | null, b: string | null): boolean {
  const [was, now] = [tokenClaims(a)?.sub, tokenClaims(b)?.sub];
  return !was || !now || was === now;
}

/** The access token a request went out with ("" for none). */
export const sentToken = (config: { headers: { Authorization?: unknown } }): string =>
  String(config.headers.Authorization ?? "").replace(/^Bearer\s+/, "");

/** One tab at a time. Without browser locks (no https, old Safari), when one is refused, or when its holder sleeps, `work` just runs. */
async function oneTabAtATime<T>(name: string, work: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return work();
  let started: Promise<T> | undefined;
  try {
    // Ends the wait for the lock only, never a renewal that has it.
    const signal = AbortSignal.timeout(RENEW_TIMEOUT_MS + 5_000);
    return await navigator.locks.request(name, { signal }, () => (started = work()));
  } catch {
    return started ?? work();
  }
}

function noAnswerAfter<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Network Error")), ms); // the message `noResponse` knows
    void work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** This tab's open renewals, by the refresh token they send. */
const running = new Map<string, Promise<{ token: string; data: TokenPair | null }>>();

/**
 * W-3695: renews the session stored under `keys` once, however many tabs ask, and stores it. Resolves with the access
 * token to use; `data` is the server's answer, null when another tab had already renewed. That token may be another
 * person's who signed in meanwhile: check `sameUser` before a call is sent again. Rejects with `ask`'s error, or a plain
 * one when there is no session of this person left to renew. `sent` is the token that was refused (default: the stored one).
 */
export async function renewOnce<T extends TokenPair>(
  keys: TokenPair,
  ask: (refreshToken: string) => Promise<{ data: T }>,
  sent?: string,
): Promise<{ token: string; data: T | null }> {
  const stored = () => localStorage.getItem(keys.accessToken);
  const used = sent || stored();
  const renewedElsewhere = () => {
    const token = stored();
    return token && token !== used ? { token, data: null } : null;
  };
  const work = async () => {
    const already = renewedElsewhere();
    if (already) return already;
    const refreshToken = localStorage.getItem(keys.refreshToken);
    if (!refreshToken || !sameUser(used, refreshToken)) throw new Error("No refresh token");
    const { data } = await ask(refreshToken);
    requireToken(data);
    const meanwhile = renewedElsewhere();
    if (meanwhile) return meanwhile;
    // Signed out meanwhile: the answer brings nothing back.
    if (
      localStorage.getItem(keys.refreshToken) !== refreshToken ||
      !sameUser(used, data.accessToken)
    )
      throw new Error("No refresh token");
    localStorage.setItem(keys.accessToken, data.accessToken);
    localStorage.setItem(keys.refreshToken, data.refreshToken);
    return { token: data.accessToken, data };
  };
  const already = renewedElsewhere();
  if (already) return already;
  const id = `${keys.refreshToken} ${localStorage.getItem(keys.refreshToken)}`;
  let renewal = running.get(id) as Promise<{ token: string; data: T | null }> | undefined;
  if (!renewal) {
    // The lock's name differs per surface, so staff, buyer and platform admin never wait for each other.
    renewal = oneTabAtATime(`renew ${keys.refreshToken}`, work).finally(() => running.delete(id));
    running.set(id, renewal);
  }
  try {
    return await noAnswerAfter(RENEW_TIMEOUT_MS, renewal);
  } catch (err) {
    // Refused or no answer, but a token was stored meanwhile: that one is used.
    const meanwhile = renewedElsewhere();
    if (meanwhile) return meanwhile;
    throw err;
  }
}
