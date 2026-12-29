import {
  summarizeByFamily,
  type CountableLine,
  type FamilyRow,
  type LineFamily,
} from "./line-counts";
import { productFamily, type FamilyProduct } from "./product-totals";

const BARCODE = /\bupc\b\W*\d*|\b\d{8,}\b/gi;
/** The last dash (or bar) with a space after it: what follows is the flavor. */
const LAST_DASH = /\s*[-–—|\uFFFD]\s+(?!.*[-–—|\uFFFD]\s)/;

const hasNumber = (word: string): boolean => /\d/.test(word);
const tidy = (name: string): string => name.replace(BARCODE, " ").replace(/\s+/g, " ").trim();

/** Lower-case words; "5-CT", "5 ct" and "5CTS" are one word, and "X+" is not "X". */
const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/(\d)[\s-]+(?=(?:ct|pk|pc|ml|mg|gm?|oz|lb)s?\b)/g, "$1")
    .replace(/(\d(?:ct|pk|pc|gm|lb))s\b/g, "$1")
    .match(/[\p{L}\p{N}]+(?:[.,][\p{L}\p{N}]+)*\+?/gu) ?? [];

const keyOf = (stem: string[], all: string[]): string =>
  JSON.stringify([stem, all.filter(hasNumber).sort()]);

/** The part of a name its flavors share, plus every number in the name: 15k is never 25k. */
function nameStem(name: string): { key: string; text: string; dashed: boolean } | null {
  const clean = tidy(name);
  const all = wordsOf(clean);
  const dash = LAST_DASH.exec(clean);
  const text = dash ? clean.slice(0, dash.index) : "";
  const first = all.findIndex(hasNumber);
  const twoNumbers = all.filter(hasNumber).length > 1;
  const stem = dash ? wordsOf(text) : twoNumbers && first > 0 ? all.slice(0, first + 1) : [];
  return stem.some(hasNumber) ? { key: keyOf(stem, all), text, dashed: !!dash } : null;
}

/** The words every name starts and ends with: "Acme Bar 35K" + "5-CT". */
function sharedName(names: string[]): string {
  const all = names.map((n) => tidy(n).split(" "));
  const [one] = all;
  const room = Math.min(...all.map((w) => w.length));
  const same = (at: number) =>
    all.every((w) => w.at(at)!.toLowerCase() === one.at(at)!.toLowerCase());
  let head = 0;
  while (head < room && same(head)) head++;
  let tail = 0;
  while (tail < room - head && same(-1 - tail)) tail++;
  return [...one.slice(0, head), ...one.slice(one.length - tail)].join(" ");
}

/**
 * W-2719: "Total by product" for any catalog. A real family counts as `summarizeByFamily` counts it;
 * without one, products group by the part of their names the flavors share. For the totals only: the
 * family price offer reads `productFamily`, never this.
 */
export function summarizeByProduct<L extends CountableLine>(
  lines: ReadonlyArray<L>,
  productOf: (line: L) => FamilyProduct | null | undefined,
): FamilyRow[] {
  const stems = new Map<string, NonNullable<ReturnType<typeof nameStem>>>(); // by product id
  const groups = new Map<string, Map<string, string>>(); // stem key -> product id -> name
  const real = new Map<string, LineFamily | null>(); // a real family by the same key; null = two of them
  const parents = new Set(lines.map((line) => productOf(line)?.parentProductId));
  for (const line of lines) {
    const p = productOf(line);
    const own = productFamily(p);
    if (!p || !own) continue;
    // a parent sold beside its own linked flavors stays with them
    if (own.key !== p.id || parents.has(p.id)) {
      const words = wordsOf(tidy(own.name));
      const key = keyOf(words, words);
      real.set(key, real.has(key) && real.get(key)?.key !== own.key ? null : own);
      continue;
    }
    const stem = nameStem(p.name);
    if (!stem) continue;
    stems.set(p.id, stem);
    groups.set(stem.key, (groups.get(stem.key) ?? new Map()).set(p.id, p.name));
  }
  return summarizeByFamily(lines, (line) => {
    const p = productOf(line);
    if (p === null) return null;
    const own = productFamily(p);
    const stem = own && stems.get(own.key);
    if (!stem) return own;
    const family = real.get(stem.key);
    if (family) return family;
    const names = groups.get(stem.key)!;
    const dashed = [...names.keys()].every((id) => stems.get(id)!.dashed);
    // no dash = the flavor's place is a guess: two such names can be two products, three are flavors
    if (names.size < (dashed ? 2 : 3)) return own;
    return { key: `name:${stem.key}`, name: dashed ? stem.text : sharedName([...names.values()]) };
  });
}
