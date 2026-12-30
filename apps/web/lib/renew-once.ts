import { requireToken } from "./refresh-no-answer";

/** A renewal that takes longer counts as no answer (W-2749). Long, because the server may already have renewed. */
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

/** One tab at a time. Without browser locks (no https, old Safari), or when one is refused, `work` just runs. */
async function oneTabAtATime<T>(name: string, work: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return work();
  let started: Promise<T> | undefined;
  try {
    return await navigator.locks.request(name, () => (started = work()));
  } catch {
    return started ?? work();
  }
}

/**
 * W-3695: renews the session stored under `keys` once, however many tabs ask, and stores it. Resolves with the access
 * token to use; `data` is the server's answer, null when another tab had already renewed. That token may be another
 * person's who signed in meanwhile: check `sameUser` before a call is sent again. Rejects with `ask`'s error, or a plain
 * one when there is no session of this person left to renew. `sent` is the token that was refused (default: the stored one).
 */
export async function renewOnce<T extends TokenPair>(
  keys: TokenPair,
  ask: (refreshToken: string, limit: { timeout: number }) => Promise<{ data: T }>,
  sent?: string,
): Promise<{ token: string; data: T | null }> {
  const stored = () => localStorage.getItem(keys.accessToken);
  const used = sent || stored();
  const renewedElsewhere = () => {
    const token = stored();
    return token && token !== used ? { token, data: null } : null;
  };
  // The key differs per surface, so staff, buyer and platform admin never wait for each other.
  return oneTabAtATime(`renew ${keys.refreshToken}`, async () => {
    const already = renewedElsewhere();
    if (already) return already;
    const refreshToken = localStorage.getItem(keys.refreshToken);
    if (!refreshToken || !sameUser(used, refreshToken)) throw new Error("No refresh token");
    let data: T;
    try {
      ({ data } = await ask(refreshToken, { timeout: RENEW_TIMEOUT_MS }));
      requireToken(data);
    } catch (err) {
      const meanwhile = renewedElsewhere();
      if (meanwhile) return meanwhile;
      throw err;
    }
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
  });
}
