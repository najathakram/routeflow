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

/** What kind of goods. Kept in a picked name's row; a dash row that leaves one out takes no picked name in. */
const KIND = /^(?:kit|pod|battery|batterie|device|refill|cartridge|charger|jar|bag|bottle|tub)s?$/;
/** A unit `wordsOf` leaves apart from its number ("5 qt"). */
const LOOSE_UNIT =
  /^(?:mm|cm|qt|quart|gal|gallon|(?:milli)?(?:liter|litre)|pt|pint|yd|yard|meter|metre|ounce|pound|kilo|(?:kilo|milli)?gram|mil|watt|volt)s?$/;

/** "Strawberry Z-Pop": a plain word, then one letter joined to a longer word. S, M, L and X are sizes or models. */
const JOINED_LETTER = /(?<![\p{L}\p{N}]|\p{N}\s*)(\p{L}{2,})\s+(?![smlx]-)(\p{L})-(?=\p{L}{2})/giu;

/** `hides`: the flavor holds a kind, or a unit for the number before it, that the key leaves out. */
type Stem = LineFamily & { hides?: boolean };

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

/** The words of a flavor: "Strawberry Z-Pop" has no letter of its own. */
const flavorWords = (flavor: string): string[] =>
  wordsOf(
    flavor.replace(JOINED_LETTER, (all, word, letter) =>
      VERSION.test(word.toLowerCase()) ? all : `${word} ${letter}`,
    ),
  );

const plainWords = (words: string[]): string[] =>
  words.filter((w) => /^\p{L}/u.test(w) && !hasNumber(w) && !UNIT.test(w));

/**
 * What a name says before its flavor, plus any size ("1 qt") or version the flavor holds. Only with a dash,
 * and only when two plain words and a size or model number come before it: in doubt, no group.
 */
function nameStem(name: string): Stem | null {
  const clean = tidy(name);
  const dash = LAST_DASH.exec(clean);
  if (!dash) return null;
  const text = clean.slice(0, dash.index);
  const stem = wordsOf(text);
  if (plainWords(stem).length < 2) return null;
  if (!stem.some((w) => hasNumber(w) && !COUNT_OR_PRICE.test(w))) return null;
  const flavor = flavorWords(clean.slice(dash.index + dash[0].length));
  const more = flavor.filter(
    (w, i, all) => hasNumber(w) || VERSION.test(w) || BARE_NUMBER.test(all[i - 1] ?? ""),
  );
  return {
    key: [...stem, ...more].join(" "),
    name: [text, ...more.map((w) => w.toUpperCase())].join(" "),
    hides: flavor.some((w, i) => KIND.test(w) || (!i && isSizeAfter(stem.at(-1)!, w))),
  };
}

/** A mark or unit right behind a bare number ("6" and then an inch mark, "5" and then "qt"). */
const isSizeAfter = (number: string, w: string): boolean =>
  BARE_NUMBER.test(number) && (UNIT.test(w) || LOOSE_UNIT.test(w) || !/^[\p{L}\p{N}]/u.test(w));

/**
 * The longest picked beginning a name starts with, word for word. Sizes, versions and kinds stay in the key,
 * and so does the mark or unit right behind a beginning that ends in a number (6 " is not 6 ').
 */
function pickedStem(name: string, picked: ReadonlySet<string>): LineFamily | null {
  const all = wordsOf(name);
  for (const { index } of [...name.matchAll(/\s|$/g)].reverse()) {
    const text = name.slice(0, index).replace(/[\s,:;|\-–—\uFFFD]+$/, "");
    const start = wordsOf(text);
    const key = start.join(" ");
    if (!picked.has(key) || !`${all.join(" ")} `.startsWith(`${key} `)) continue;
    const more = flavorWords(name.slice(index)).filter((w, i, rest) => {
      if (hasNumber(w) || VERSION.test(w) || KIND.test(w)) return true;
      return i ? BARE_NUMBER.test(rest[i - 1]) : isSizeAfter(start.at(-1)!, w);
    });
    return {
      key: [key, ...more].join(" "),
      name: [text, ...more.map((w) => w.toUpperCase())].join(" "),
    };
  }
  return null;
}

/**
 * W-2719: "Total by product" for any catalog. A real family counts as `summarizeByFamily` counts it;
 * without one, products group by the part of their names the flavors share. For the totals only: the
 * family price offer reads `productFamily`, never this. `picked`: the beginnings of names the business
 * chose (`invoice.productLineNames`), for names the dash rule can't group.
 */
export function summarizeByProduct<L extends CountableLine>(
  lines: ReadonlyArray<L>,
  read: (line: L) => FamilyProduct | null | undefined,
  picked: ReadonlyArray<string> = [],
): FamilyRow[] {
  // read without a name for its row: not known, so the list hides as for a product that wasn't read
  const productOf = (line: L) => {
    const p = read(line);
    return p && productFamily(p)?.name == null ? undefined : p;
  };
  const beginnings = new Set(
    picked
      .map((text) => wordsOf(tidy(text)))
      .flatMap((w) => (plainWords(w).length ? w.join(" ") : [])),
  );
  const names = new Map<string, string>(); // by product id, those in no real family
  const stems = new Map<string, Stem>(); // by product id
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
    names.set(p.id, tidy(p.name));
    const stem = nameStem(p.name);
    if (!stem) {
      // the product without a flavor: it joins a group of its very name, but never makes one
      stems.set(p.id, { key: wordsOf(tidy(p.name)).join(" "), name: tidy(p.name) });
      continue;
    }
    stems.set(p.id, stem);
    groups.set(stem.key, (groups.get(stem.key) ?? new Set()).add(p.id));
  }
  // a dash groups two or more names first; the picked beginnings are for the names it leaves alone
  const isGroup = (key: string) => (groups.get(key)?.size ?? 0) > 1;
  const alone: Array<[string, LineFamily]> = [];
  const mixed = new Set<string>(); // groups by a dash that hide a size or kind: no pick joins them
  for (const [id, name] of names) {
    const { key, hides } = stems.get(id)!;
    const stem = pickedStem(name, beginnings);
    if (real.get(key)) continue;
    if (isGroup(key)) {
      if (hides || (stem && stem.key !== key && groups.get(key)!.has(id))) mixed.add(key);
    } else if (stem) alone.push([id, stem]);
    else if (hides) {
      stems.delete(id); // it stays alone: no pick may join it either
      groups.delete(key);
    }
  }
  for (const [id, stem] of alone) {
    if (mixed.has(stem.key)) continue;
    groups.get(stems.get(id)!.key)?.delete(id);
    stems.set(id, stem);
    groups.set(stem.key, (groups.get(stem.key) ?? new Set()).add(id));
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
