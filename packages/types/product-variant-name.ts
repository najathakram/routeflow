/**
 * The variant-name rules the web needs to judge a typed name the way the server does. The api keeps a twin
 * (`apps/api/src/products/product-variant-name.ts`, which it cannot runtime-import from here), pinned to this file by
 * `product-variant-name.parity.spec.ts`. Change both together.
 */

/**
 * Strips REPEATED leading "<parent full name> - " prefixes. Both sides are compared NFC-normalised, trimmed, with
 * internal whitespace collapsed and case-folded. Only the parent's FULL name plus the separator counts. The remainder
 * keeps its own casing; a value that is nothing but the prefix(es), or has none, is returned as given.
 */
export function stripParentPrefix(value: string, parentName: string | null | undefined): string {
  const name = parentPattern(parentName);
  if (!name) return value;
  const leading = new RegExp(`^\\s*${name}\\s+-\\s+`, "iu");
  const prefixOnly = new RegExp(`^\\s*${name}\\s+-\\s*$`, "iu");
  let bare = value.normalize("NFC");
  let stripped = false;
  for (;;) {
    const m = leading.exec(bare);
    if (!m) break;
    const rest = bare.slice(m[0].length);
    if (rest.trim().length === 0) break;
    bare = rest;
    stripped = true;
  }
  if (!stripped || prefixOnly.test(bare.trim())) return value;
  return bare.trim();
}

/** The parent's name as a regex source (tokens joined by `\s+`, metacharacters escaped), or null with no usable name. */
function parentPattern(parentName: string | null | undefined): string | null {
  const tokens = (parentName ?? "").normalize("NFC").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  return tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
}

/** True when `value` is nothing but the parent's name and the separator, any number of times ("Acme - "). */
export function isPrefixOnly(value: string, parentName: string | null | undefined): boolean {
  const name = parentPattern(parentName);
  if (!name) return false;
  return new RegExp(`^\\s*(?:${name}\\s*-\\s*)+$`, "iu").test(value.normalize("NFC"));
}
