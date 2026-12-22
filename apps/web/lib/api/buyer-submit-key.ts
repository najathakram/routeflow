/**
 * B1094 / W-2762: the `Idempotency-Key` for `POST /buyer/orders`. One key per buyer and seller, kept on
 * the device and reused until a save succeeds (24 hours at most), whatever the cart says by then: a lost
 * answer followed by a reload, a sign-in or an edited note must not add the same cart twice. Emptying the
 * cart only marks the key; answers end it. The server
 * replays the same cart under that key and refuses a changed one. Dropped on success (a replay is one),
 * and on the buyer's own sign out. Pure module, no React.
 */
const PREFIX = "buyerSubmitKey_";
const TTL_MS = 24 * 60 * 60 * 1000;

type Held = { key: string; at: number; emptied?: boolean };

/** Keys the browser's storage refused to keep (private browsing, storage full): this tab only. */
const unsaved = new Map<string, Held>();

function mintKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

function read(name: string): Held | null {
  const kept = unsaved.get(name);
  if (kept) return kept;
  try {
    return JSON.parse(localStorage.getItem(name) ?? "null") as Held | null;
  } catch {
    return null;
  }
}

/** WHO is submitting: the server's replay identity is customer-scoped, so a key never crosses one. */
export function buyerSubmitScope(buyerId: string | null | undefined, sellerId?: string): string {
  return `${buyerId ?? ""}|${sellerId ?? ""}`;
}

/** "Order this cart too" keeps its own key beside the first one, under this suffix. */
export const BUYER_SUBMIT_AGAIN = "|again";

export function buyerSubmitKeyFor(_payload: unknown, scope = ""): string {
  const name = PREFIX + scope;
  const held = read(name);
  if (held?.key && Date.now() - held.at < TTL_MS) return held.key;
  // A new first key starts a new buy: a second key kept beside the old one goes with it.
  if (!scope.endsWith(BUYER_SUBMIT_AGAIN)) drop(name + BUYER_SUBMIT_AGAIN);
  const next = { key: mintKey(), at: Date.now() };
  keep(name, next);
  return next.key;
}

function keep(name: string, held: Held): void {
  try {
    localStorage.setItem(name, JSON.stringify(held));
    unsaved.delete(name);
  } catch {
    unsaved.set(name, held);
  }
}

/** The buyer emptied the cart. The key stays, with its time (the send may have landed); it is only marked. */
export function markBuyerSubmitKeyEmptied(scope = ""): void {
  const held = read(PREFIX + scope);
  if (held) keep(PREFIX + scope, { ...held, emptied: true });
}

/** Is `sent` the first key, and was the cart emptied by hand since it was minted? */
export function isBuyerSubmitKeyEmptied(scope: string, sent: string): boolean {
  const held = read(PREFIX + scope);
  return held?.key === sent && held.emptied === true;
}

function drop(name: string): void {
  unsaved.delete(name);
  try {
    localStorage.removeItem(name);
  } catch {
    // storage blocked: nothing was kept there
  }
}

/**
 * That buy is over. With `sent`, only the key that was sent goes (another tab may hold a newer one);
 * without it ("Send order": the key is someone else's) both go. The first key always takes the second with it.
 */
export function clearBuyerSubmitKey(scope = "", sent?: string): void {
  const first = PREFIX + scope;
  const again = first + BUYER_SUBMIT_AGAIN;
  if (!sent || read(first)?.key === sent) {
    drop(first);
    drop(again);
  } else if (read(again)?.key === sent) {
    drop(again);
  }
}

/** The buyer signed out themselves: every seller's key goes with them. */
export function clearAllBuyerSubmitKeys(): void {
  unsaved.clear();
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith(PREFIX))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    // storage blocked
  }
}
