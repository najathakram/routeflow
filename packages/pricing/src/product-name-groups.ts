import {
  summarizeByFamily,
  type CountableLine,
  type FamilyRow,
  type LineFamily,
} from "./line-counts";
import { productFamily, wrapBetween, type FamilyProduct } from "./product-totals";

// never \b in this file: to it, an accented letter is no letter
const BARCODE =
  /(?<![\p{L}\p{N}])(?:upc(?![\p{L}\p{N}])[\s:#]*(?:[^\p{L}\p{N}]*\d{6,}(?![\p{L}\p{N}]))?|\d{11,14}(?![\p{L}\p{N}]))/giu;
/** The last dash (or bar) with a space after it: what follows is the flavor. */
const LAST_DASH = /\s*[-–—|\uFFFD]\s+(?!.*[-–—|\uFFFD]\s)/;
/** Says how many or how much money, never which product. */
const COUNT_OR_PRICE = /^\$|^\d[\d.,]*(?:ct|count|pk|pack|pc|piece)s?$/;
const UNIT = /^(?:ct|count|pk|pack|pc|piece|ml|mg|gm?|kg|oz|lb|in(?:ch(?:es)?)?|f(?:oo|ee)?t|k)s?$/;
/** Sizes and models, compared as typed. A word missing here only leaves its line on a row of its own. */
const SIZE =
  /^(?:\+|\p{L}\+?|plus|pro|max|ultra|mini|china|indo(?:n[ea]sian?)?|nixodine|extra|(?:x+|extra)-?(?:[sl]|small|large)|x+|sml?|small|med(?:ium)?|lr?g|large|mm|cm|qt|pt|gal|kg)$/u;

/**
 * Flavors and scents only: never a word that can be a size, a model or a kind of goods. A color counts only in
 * front of one ("Blue Razz"): alone it can stand for a size. A word missing here is safe, its line stays apart.
 */
const FLAVOR =
  "(?:(?:black|blue|green|pink|purple|red|white|yellow) )?(?:a[cç]a[ií]|apple|apricot|banana|berry|berries|blackberry|blackcurrant|blueberry|bubble ?gum|butter pecan|butterscotch|cantaloupe|caramel|cherry|chocolate|cinnamon|citrus|coconut|cola|cookies (?:and|&|n) cream|cool|cotton candy|cranberry|cream soda|dragon ?fruit|fruit|(?:fruit|tropical) punch|grape|grapefruit|guava|honeydew|ice|iced|icy|jasmine|kiwi|lavender|lemon|lemonade|licorice|lime|lychee|mango|melon|menthol|mint|orange|papaya|passion ?fruit|peach|pear|peppermint|pi[nñ]a colada|pineapple|plum|pomegranate|raspberry|razz|root beer|rose|s'?mores|sour|spearmint|strawberry|sweet|tamarind|tangerine|tobacco|toffee|vanilla|watermelon|wild berry|wintergreen)";
/** One or more of them, as whole words: "Blue Razz", "Mint/Lime", never the X or the minus beside them. */
const FLAVORS = new RegExp(`(?<![^ ])${FLAVOR}(?:(?: | ?[-/&,] ?| and )${FLAVOR})*(?![^ ])`, "gu");

const hasNumber = (word: string): boolean => /\p{N}/u.test(word);
const tidy = (name: string): string =>
  name.normalize("NFC").replace(BARCODE, " ").replace(/\s+/g, " ").trim();

/** One spelling for case, spaces, dashes, brackets, ".5" and counts ("5-CT", "5 ct", "5CTS"). It drops nothing else. */
const plain = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[−–—]/g, "-")
    .replace(/(?<=\p{L})[’‘´`](?=\p{L})/gu, "'")
    .replace(/[()[\]]|[,;:.](?=\s|$)/g, " ")
    .replace(/(^|[^\d\p{L}])\.(?=\d)/gu, "$10.")
    .replace(
      /(\d)[\s-]+(?=(?:ct|count|pk|pack|pc|piece|ml|mg|gm?|oz|lb|in(?:ch(?:es)?)?|f(?:oo|ee)?t)s?(?![\p{L}\p{N}]))/gu,
      "$1",
    )
    .replace(/-(?=\d[\d.,]*(?:ct|count|pk|pack|pc|piece)s?(?![\p{L}\p{N}]))/gu, " ") // a dash, not a minus
    .replace(/(\d(?:ct|pk|pc|gm|lb))s(?![\p{L}\p{N}])/gu, "$1")
    .replace(/\s+/g, " ")
    .trim();

const plainWords = (text: string): string[] =>
  text.split(/[\s/&-]+/).filter((w) => /^\p{L}/u.test(w) && !hasNumber(w) && !UNIT.test(w));

/**
 * What a name says before its flavor, plus the size or model the flavor holds ("1 qt", "Large"). Only with a
 * dash, only when two plain words and a size or model number come before it, and only when every word after it
 * is known: a flavor, or a size or model standing together. In doubt, no group.
 */
function nameStem(name: string): (LineFamily & { start: string; known: boolean }) | null {
  const clean = tidy(name);
  const dash = LAST_DASH.exec(clean);
  if (!dash) return null;
  const text = clean.slice(0, dash.index);
  const stem = plain(text);
  if (plainWords(stem).length < 2) return null;
  if (!stem.split(" ").some((w) => hasNumber(w) && !COUNT_OR_PRICE.test(w))) return null;
  // the spaces stay: "10 Mint" is ten of them, "Mint 10" is a size
  const size = plain(clean.slice(dash.index + dash[0].length)).replace(FLAVORS, "");
  const words = size.trim().split(" ");
  const known = !size || words.every((w) => hasNumber(w) || SIZE.test(w));
  if (!size || !known) return { start: stem, known, key: stem, name: text };
  const row = `${text} - ${size.trim().toUpperCase()}`;
  return { start: stem, known, key: `${stem} - ${size}`, name: row };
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
  const starts = new Map<string, string>(); // a shared row's key -> what its names start with
  const unknown = new Map<string, string>(); // a product with a word not known -> what its name starts with
  const parents = new Set(lines.map((line) => productOf(line)?.parentProductId));
  for (const line of lines) {
    const p = productOf(line);
    const own = productFamily(p);
    if (!p || !own) continue;
    // a parent sold beside its own linked flavors stays with them
    if (own.key !== p.id || parents.has(p.id)) {
      const key = plain(tidy(own.name));
      // only a barcode, marks or a size is no name to join by
      if (plainWords(key).length) {
        real.set(key, real.has(key) && real.get(key)?.key !== own.key ? null : own);
        starts.set(own.key, key);
      }
      continue;
    }
    const stem = nameStem(p.name);
    if (stem?.known) starts.set(`name:${stem.key}`, stem.start);
    else {
      if (stem) unknown.set(p.id, stem.start);
      // the product without a flavor: it joins a group of its very name, but never makes one
      stems.set(p.id, { key: plain(tidy(p.name)), name: tidy(p.name) });
      continue;
    }
    stems.set(p.id, stem);
    groups.set(stem.key, (groups.get(stem.key) ?? new Set()).add(p.id));
  }
  const rows = summarizeByFamily(lines, (line) => {
    const p = productOf(line);
    if (p === null) return null;
    const own = productFamily(p);
    const stem = own && stems.get(own.key);
    if (!stem) return own;
    const family = real.get(stem.key);
    if (family) return family;
    const size = groups.get(stem.key)?.size ?? 0;
    return size > 1 ? { key: `name:${stem.key}`, name: stem.name } : own;
  });
  // a line of the same start that may be one more flavor: say that the total isn't all of them
  return rows.map((row) => {
    const start = starts.get(row.key);
    if (start === undefined) return row;
    const all = rows.reduce((n, r) => (unknown.get(r.key) === start ? n + r.lines : n), row.lines);
    if (all === row.lines) return row;
    return { ...row, name: `${row.name} ${wrapBetween(`(${row.lines} of ${all} lines)`)}` };
  });
}
