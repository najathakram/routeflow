import { displayProductName } from "./api/product-name";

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

/** What a product stores about its name now. */
export interface StoredProductName {
  name: string;
  variantName?: string | null;
  nameIsWhole?: boolean;
  parentProductId?: string | null;
}

const sameText = (a: string, b: string | null | undefined) =>
  a.replace(/\s+/g, "").toLowerCase() === (b ?? "").replace(/\s+/g, "").toLowerCase();

/**
 * W-3743: the name people see once a product is saved in `family`, for the line "Name will be: ...". `stored` is null
 * for a new product; `sent.name` is only a name the person typed. The api's `variantNameWrite` decides what is stored;
 * `name-after-save.parity.spec.ts` pins this preview to it.
 */
export function nameAfterSave(
  stored: StoredProductName | null,
  family: string,
  sent: { name?: string; variantName: string },
): string {
  const flavor = stripParentPrefix(sent.variantName.trim(), family) || stored?.variantName || "";
  const shown = (name: string, nameIsWhole: boolean) =>
    displayProductName({
      name,
      variantName: flavor || null,
      nameIsWhole,
      parent: { name: family },
    });
  // New, or an old short product: the family's name and the flavor.
  if (!stored || (stored.parentProductId && !stored.nameIsWhole))
    return shown(flavor || stored?.name || "", false);
  const typed = sent.name?.trim();
  if (typed && typed !== stored.name) {
    const bare = stripParentPrefix(typed, family);
    const isLabel =
      sameText(stored.parentProductId ? typed : bare, flavor) ||
      sameText(typed, sent.variantName) ||
      (!!stored.parentProductId && sameText(typed, stored.variantName));
    if (!isLabel) return shown(bare === typed ? typed : `${family} - ${bare}`, true);
  }
  // A complete name follows its flavor when it ends with the old one.
  const old = stored.parentProductId ? parentPattern(stored.variantName) : null;
  const ending = old && new RegExp(`^(|.*[^\\p{L}\\p{N}])${old}\\s*$`, "isu").exec(stored.name);
  const follows = ending && flavor !== stored.variantName;
  return shown(follows ? `${ending[1]}${flavor}` : stored.name, true);
}
