/**
 * W-1504 PR-5b R-565 (HIGH 2): the stored-meta credential rule of #4697's audit scanner (c989e6c7fe `scanMeta`), as a
 * test oracle. A row a writer builds must pass it, or the writer's own change throws and rolls back once that scanner
 * is on the base. Mirrors the rule only for specs; production keeps one scanner (`writeAuditEvent`). When both PRs
 * have landed, the specs that use this can call the real scanner and this file goes.
 *   - a key whose normalised name (lowercase, no `_ - .`) contains password / secret / token / apikey, or is pin / pinhash;
 *   - a `{ key: <credential name>, ... }` object carrying anything beside `key` and `changed`.
 */
const WORDS = ["password", "secret", "token", "apikey"];
const EXACT = new Set(["pin", "pinhash"]);
const KEY_ONLY = new Set(["key", "changed"]);

const normalise = (name: string) => name.toLowerCase().replace(/[_.-]/g, "");
export const namesCredential = (name: string) =>
  EXACT.has(normalise(name)) || WORDS.some((w) => normalise(name).includes(w));

/** Every violation in a stored meta (empty = the scanner would accept it). */
export function credentialViolations(meta: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach(walk);
    const entries = Object.entries(v);
    for (const [k, x] of entries) {
      if (namesCredential(k)) out.push(`key "${k}"`);
      if (k === "key" && typeof x === "string" && namesCredential(x)) {
        const extra = entries.filter(([o]) => !KEY_ONLY.has(o)).map(([o]) => o);
        if (extra.length) out.push(`{ key: "${x}" } carries ${extra.join(", ")}`);
      }
      walk(x);
    }
  };
  walk(meta);
  return out;
}
