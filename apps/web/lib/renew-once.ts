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

/** Ends the session under `keys`. `refused`, by the server and not the person: a slower tab's token for it still counts. */
export function forgetSession(keys: TokenPair, refused = false): void {
  const last = localStorage.getItem(keys.refreshToken);
  localStorage.removeItem(keys.accessToken);
  localStorage.removeItem(keys.refreshToken);
  if (!refused) localStorage.removeItem(refusedMark(keys));
  else if (last) localStorage.setItem(refusedMark(keys), tail(last));
}
const refusedMark = (keys: TokenPair) => `${keys.refreshToken}:refused`;
/** Enough to know a token by, useless as one. */
const tail = (token: string) => token.slice(-16);

/** One tab at a time. When the browser refuses the lock or its holder sleeps, `work` just runs. */
async function oneTabAtATime<T>(name: string, work: () => Promise<T>): Promise<T> {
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

type Renewal<T> = Promise<{ token: string; data: T | null }>;
/** This tab's open renewals, by the refresh token they send. `pageSince`: asked by the page itself, at that time. */
const running = new Map<string, { renewal: Renewal<TokenPair>; pageSince?: number }>();
/** A renewal that came after the page had heard "no answer": its next ask, 15 s later at most, takes it. */
const late = new Map<string, { token: string; data: TokenPair | null }>();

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
    // Signed out meanwhile: the answer brings nothing back. Another tab's refusal of this same token is no sign-out.
    const left = localStorage.getItem(keys.refreshToken);
    const ours = left
      ? left === refreshToken
      : localStorage.getItem(refusedMark(keys)) === tail(refreshToken);
    if (!ours || !sameUser(used, data.accessToken)) throw new Error("No refresh token");
    localStorage.setItem(keys.accessToken, data.accessToken);
    localStorage.setItem(keys.refreshToken, data.refreshToken);
    return { token: data.accessToken, data };
  };
  const already = renewedElsewhere();
  if (already) return already;
  const kept = late.get(keys.accessToken) as { token: string; data: T | null } | undefined;
  late.delete(keys.accessToken);
  if (!sent && kept && kept.token === stored()) return kept;
  let asked: Renewal<TokenPair> | undefined;
  try {
    // Without browser locks (no https, old Safari) each caller asks by itself and waits as long as it takes.
    if (!navigator.locks) return await work();
    const id = `${keys.refreshToken} ${localStorage.getItem(keys.refreshToken)}`;
    let open = running.get(id);
    // The page's own renewal got no answer: a call then asks by itself, past the lock that renewal holds.
    const unanswered =
      !!sent && performance.now() - (open?.pageSince ?? Infinity) >= RENEW_TIMEOUT_MS;
    if (!open || unanswered) {
      // The lock's name differs per surface, so staff, buyer and platform admin never wait for each other.
      const renewal = unanswered ? work() : oneTabAtATime(`renew ${keys.refreshToken}`, work);
      const mine = { renewal, pageSince: sent ? undefined : performance.now() };
      const done = () => running.get(id) === mine && running.delete(id);
      renewal.then(done, done);
      running.set(id, (open = mine));
    }
    asked = open.renewal;
    const renewed = await noAnswerAfter(RENEW_TIMEOUT_MS, open.renewal as Renewal<T>);
    if (!sent) late.delete(keys.accessToken); // another ask of this page has it now
    return renewed;
  } catch (err) {
    const keep = (r: { token: string; data: TokenPair | null }) => {
      late.set(keys.accessToken, r);
      setTimeout(() => late.get(keys.accessToken) === r && late.delete(keys.accessToken), 20_000);
    };
    void asked?.then(keep, () => undefined);
    // Refused or no answer, but a token was stored meanwhile: that one is used.
    const meanwhile = renewedElsewhere();
    if (meanwhile) return meanwhile;
    throw err;
  }
}
