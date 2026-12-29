import {
  summarizeByFamily,
  type CountableLine,
  type FamilyRow,
  type LineFamily,
} from "./line-counts";
import { productFamily, type FamilyProduct } from "./product-totals";

// never \b in this file: to it, an accented letter is no letter
const BARCODE =
  /(?<![\p{L}\p{N}])(?:upc(?![\p{L}\p{N}])[\s:#]*(?:[^\p{L}\p{N}]*\d{6,}(?![\p{L}\p{N}]))?|\d{11,14}(?![\p{L}\p{N}]))/giu;
/** The last dash (or bar) with a space after it: what follows is the flavor. */
const LAST_DASH = /\s*[-–—|\uFFFD]\s+(?!.*[-–—|\uFFFD]\s)/;
/** Says how many or how much money, never which product. */
const COUNT_OR_PRICE = /^\$|^\d[\d.,]*(?:ct|count|pk|pack|pc|piece)s?$/;
const UNIT = /^(?:ct|count|pk|pack|pc|piece|ml|mg|gm?|kg|oz|lb|in(?:ch(?:es)?)?|f(?:oo|ee)?t|k)s?$/;
/** Words that make another model or size of a product, wherever the name has them ("X", "Pro", "China", "Large"). */
const VERSION =
  /^(?:\+|\p{L}\+?|plus|pro|max|ultra|mini|china|indo(?:n[ea]sian?)?|nixodine|extra|x+(?:[sl]|small|large)?|sml?|small|med(?:ium)?|lr?g|large)$/u;

/** "Strawberry Z-Pop": a plain word, then one letter joined to a longer word. S, M, L and X are sizes or models. */
const JOINED_LETTER = /(?<![\p{L}\p{N}]|\p{N}\s*)(\p{L}{2,})\s+(?![smlx]-)(\p{L})-(?=\p{L}{2})/giu;

const BARE_NUMBER = /^-?[\p{N}.,]+$/u;
const hasNumber = (word: string): boolean => /\p{N}/u.test(word);
const tidy = (name: string): string =>
  name.normalize("NFC").replace(BARCODE, " ").replace(/\s+/g, " ").trim();

/** Lower-case words; "5-CT", "5 ct" and "5CTS" are one word, ".5" is "0.5", 6" is not 6', "X+" is not "X", -2 is not 2. */
const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[−–—]/g, "-")
    .replace(/(?<=\p{L})['’‘´`](?=\p{L})/gu, "") // the S of "S'mores" is no size
    // "X-Large" and "Extra Large" are one word: a model X named apart from its size is not
    .replace(
      /(?<![\p{L}\p{N}])(?:(\d*x+)-|extra[\s-]+)(?=(?:[sl]|small|large)(?![\p{L}\p{N}'’´`]))/gu,
      (_, x) => x ?? "x",
    )
    .replace(/(^|[^\d\p{L}])\.(?=\d)/gu, "$10.")
    .replace(
      /(\d)[\s-]+(?=(?:ct|count|pk|pack|pc|piece|ml|mg|gm?|oz|lb|in(?:ch(?:es)?)?|f(?:oo|ee)?t)s?(?![\p{L}\p{N}]))/gu,
      "$1",
    )
    .replace(/-(?=\d[\d.,]*(?:ct|count|pk|pack|pc|piece)s?(?![\p{L}\p{N}]))/gu, " ") // a dash, not a minus
    .replace(/(\d(?:ct|pk|pc|gm|lb))s(?![\p{L}\p{N}])/gu, "$1")
    .match(
      /(?:\$|(?<![\p{L}\p{N}])-(?=\d)|(?<=\p{L})-(?=\d+\.\d))?[\p{L}\p{N}]+(?:[.,][\p{L}\p{N}]+)*(?:\+|(?<=\p{N})['"’”′″]+)?|[+%#'"’”′″]+/gu,
    ) ?? [];

const plainWords = (words: string[]): string[] =>
  words.filter((w) => /^\p{L}/u.test(w) && !hasNumber(w) && !UNIT.test(w));

/**
 * What a name says before its flavor, plus any size ("1 qt") or version the flavor holds. Only with a dash,
 * and only when two plain words and a size or model number come before it: in doubt, no group.
 */
function nameStem(name: string): LineFamily | null {
  const clean = tidy(name);
  const dash = LAST_DASH.exec(clean);
  if (!dash) return null;
  const text = clean.slice(0, dash.index);
  const stem = wordsOf(text);
  if (plainWords(stem).length < 2) return null;
  if (!stem.some((w) => hasNumber(w) && !COUNT_OR_PRICE.test(w))) return null;
  const flavor = clean
    .slice(dash.index + dash[0].length)
    .replace(JOINED_LETTER, (all, word, letter) =>
      VERSION.test(word.toLowerCase()) ? all : `${word} ${letter}`,
    );
  const more = wordsOf(flavor).filter(
    (w, i, all) => hasNumber(w) || VERSION.test(w) || BARE_NUMBER.test(all[i - 1] ?? ""),
  );
  return {
    key: [...stem, ...more].join(" "),
    name: [text, ...more.map((w) => w.toUpperCase())].join(" "),
  };
}

/**
 * W-2719: "Total by product" for any catalog. A real family counts as `summarizeByFamily` counts it;
 * without one, products group by the part of their names the flavors share. For the totals only: the
 * family price offer reads `productFamily`, never this.
 */
export function summarizeByProduct<L extends CountableLine>(
  lines: ReadonlyArray<L>,
  read: (line: L) => FamilyProduct | null | undefined,
): FamilyRow[] {
  // read without a name for its row: not known, so the list hides as for a product that wasn't read
  const productOf = (line: L) => {
    const p = read(line);
    return p && productFamily(p)?.name == null ? undefined : p;
  };
  const stems = new Map<string, LineFamily>(); // by product id
  const groups = new Map<string, Set<string>>(); // stem key -> product ids
  const real = new Map<string, LineFamily | null>(); // a real family by the same key; null = two of them
  const parents = new Set(lines.map((line) => productOf(line)?.parentProductId));
  for (const line of lines) {
    const p = productOf(line);
    const own = productFamily(p);
    if (!p || !own) continue;
    // a parent sold beside its own linked flavors stays with them
    if (own.key !== p.id || parents.has(p.id)) {
      const words = wordsOf(tidy(own.name));
      const key = words.join(" ");
      // only a barcode, marks or a size is no name to join by
      if (plainWords(words).length)
        real.set(key, real.has(key) && real.get(key)?.key !== own.key ? null : own);
      continue;
    }
    const stem = nameStem(p.name);
    if (!stem) {
      // the product without a flavor: it joins a group of its very name, but never makes one
      stems.set(p.id, { key: wordsOf(tidy(p.name)).join(" "), name: tidy(p.name) });
      continue;
    }
    stems.set(p.id, stem);
    groups.set(stem.key, (groups.get(stem.key) ?? new Set()).add(p.id));
  }
  return summarizeByFamily(lines, (line) => {
    const p = productOf(line);
    if (p === null) return null;
    const own = productFamily(p);
    const stem = own && stems.get(own.key);
    if (!stem) return own;
    const family = real.get(stem.key);
    if (family) return family;
    const size = groups.get(stem.key)?.size ?? 0;
    return size > 1 ? { ...stem, key: `name:${stem.key}` } : own;
  });
}
