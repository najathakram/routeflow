/**
 * A fresh client-side id for a list row (an order line, a standing-order line, a route stop). `Date.now()`
 * alone repeats within one millisecond (Paste list, Order again), so two rows shared an id and an edit or a
 * remove hit both. `crypto.randomUUID` is absent on a non-secure origin; the fallback adds a module counter,
 * which cannot repeat within one page whatever `Date.now` and `Math.random` return.
 */
let seq = 0;

export function newClientId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  seq += 1;
  return `${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
