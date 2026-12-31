import { summarizeByFamily, type CountableLine, type FamilyRow } from "./line-counts";
import { productFamily, wrapBetween, type FamilyProduct } from "./product-totals";

/** W-2719: a product line a person confirmed: its name, and the whole names of the products in it. */
export interface ProductLine {
  name: string;
  products: string[];
}

/** The stored text. Never saved or unreadable = none. */
export function parseProductLines(raw: string | null | undefined): ProductLine[] {
  try {
    const list: unknown = JSON.parse(raw ?? "");
    if (!Array.isArray(list)) return [];
    return list.filter(
      (l): l is ProductLine =>
        typeof l?.name === "string" &&
        Array.isArray(l.products) &&
        l.products.every((p: unknown) => typeof p === "string"),
    );
  } catch {
    return [];
  }
}

/**
 * The stored text after a change. A product is in one line only; a line with no product left is gone. Two lines
 * whose names are the same but for case and spaces are one line, as in the sum. A saved product stays in its line
 * unless `drop` has it: an older window must not undo a newer save.
 */
export function changeProductLines(
  raw: string | null,
  add: ReadonlyArray<ProductLine>,
  drop: ReadonlyArray<string>,
): string {
  const dropped = new Set(drop.map(same));
  const taken = new Set<string>();
  const lines = new Map<string, ProductLine>();
  const put = ({ name, products }: ProductLine) => {
    const line = lines.get(same(name)) ?? { name, products: [] };
    const free = products.filter((p) => !taken.has(same(p)) && taken.add(same(p)));
    if (free.length) lines.set(same(name), { ...line, products: [...line.products, ...free] });
  };
  for (const { name, products } of parseProductLines(raw)) {
    const left = products.filter((p) => !dropped.has(same(p)));
    // renamed: the whole line goes to one name, and keeps its place in the list
    const to = add.find((l) => !left.length && `${l.products}` === `${products}`);
    put(to ? { name: to.name, products } : { name, products: left });
  }
  add.forEach(put);
  return JSON.stringify([...lines.values()]);
}

/** Only case and spaces may differ from the name a person said yes to. */
const same = (name: string): string =>
  name.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
export const lineNameKey = same;
/** Kept per list: the counter draws the totals again on each key press. */
const lineMaps = new WeakMap<ReadonlyArray<ProductLine>, Map<string, string>>();
function lineByProduct(picked: ReadonlyArray<ProductLine>): Map<string, string> {
  const map =
    lineMaps.get(picked) ??
    new Map(picked.flatMap((l) => l.products.map((p) => [same(p), l.name] as const)));
  lineMaps.set(picked, map);
  return map;
}
/** What a name says without its flavor -> the saved line its new products go to: one without a country first. */
const startMaps = new WeakMap<ReadonlyArray<ProductLine>, Map<string, string>>();
function lineByStart(picked: ReadonlyArray<ProductLine>): Map<string, string> {
  const kept = startMaps.get(picked);
  if (kept) return kept;
  const map = new Map<string, string>();
  const all = picked.flatMap((l) =>
    l.products.map((p) => ({ line: l.name, split: splitName(...withoutCountry(p)) })),
  );
  for (const { line, split } of [...all.filter((m) => !m.split?.country), ...all])
    if (split && !map.has(split.key)) map.set(split.key, line);
  startMaps.set(picked, map);
  return map;
}

/**
 * W-2719: "Total by product". A product counts under its real family, else in the line a person confirmed it
 * for (by its whole name), else on its own. No word of a name is read for a sum, only for "8 of 9 lines".
 * `singles` (W-3656, a list of invoices): every product answers, and a row of one line has the product's full name.
 */
export function summarizeByProduct<L extends CountableLine>(
  lines: ReadonlyArray<L>,
  read: (line: L) => FamilyProduct | null | undefined,
  picked: ReadonlyArray<ProductLine>,
  { singles = false }: { singles?: boolean } = {},
): FamilyRow[] {
  const lineOf = lineByProduct(picked);
  const parents = new Set(lines.map((line) => read(line)?.parentProductId));
  const starts = new Map<string, Set<string>>(); // a row -> what its names say without their flavors
  const fullNames = new Map<string, string>(); // a row -> the full name of its last product
  const familyOf = (line: L) => {
    const p = read(line);
    if (p === null) return null;
    const own = productFamily(p);
    if (!p || own?.name == null) return undefined; // read without a name: not known, the list hides
    const inFamily = p.parentProductId || parents.has(p.id);
    const name = inFamily ? undefined : lineOf.get(same(p.name));
    const row = name === undefined ? own : { key: `line:${same(name)}`, name };
    fullNames.set(row.key, p.fullName ?? p.name);
    const key = inFamily ? undefined : splitName(...withoutCountry(p.name))?.key;
    if (key) starts.set(row.key, (starts.get(row.key) ?? new Set()).add(key));
    return row;
  };
  const rows = summarizeByFamily(lines, familyOf, singles);
  const startsOf = (row: FamilyRow) => [...(starts.get(row.key) ?? [])];
  return rows.map((row) => {
    if (singles && row.lines === 1) return { ...row, name: fullNames.get(row.key) ?? row.name };
    if (!row.key.startsWith("line:")) return row;
    // a product the card would offer for this line: say that the total isn't all of them
    const isMissing = (r: FamilyRow) =>
      !r.key.startsWith("line:") &&
      startsOf(r).some(
        (s) =>
          starts.get(row.key)?.has(s) &&
          `line:${same(lineByStart(picked).get(s) ?? "")}` === row.key,
      );
    const all = rows.reduce((n, r) => (isMissing(r) ? n + r.lines : n), row.lines);
    if (all === row.lines) return row;
    return { ...row, name: `${row.name} ${wrapBetween(`(${row.lines} of ${all} lines)`)}` };
  });
}

// The finder. A wrong guess here is an offer a person reads on the card, never a sum.

const BARCODE =
  /(?<![\p{L}\p{N}])(?:upc(?![\p{L}\p{N}])[\s:#]*(?:[^\p{L}\p{N}]*\d{6,}(?![\p{L}\p{N}]))?|\d{11,14}(?![\p{L}\p{N}]))/giu;
/** The last dash (or bar) with a space after it: what follows is the flavor. */
const LAST_DASH = /\s*[-–—|\uFFFD]\s+(?!.*[-–—|\uFFFD]\s)/;
const COUNTRIES = "china|indo(?:n[ea]sian?)?";
/** Where it is from, behind the product's name: no part of the product. "INDOBLEND" and a name that begins so are brands. */
const COUNTRY = new RegExp(
  String.raw`(?<=\S\s*)(?<![\p{L}\p{N}]|\p{L}-)(${COUNTRIES})(?![\p{L}\p{N}]|-\p{L})`,
  "giu",
);
/** The same with all that would hang there without it: "(Made in China)", ", China", "- China" before a dash or the end. */
const COUNTRY_PLACE = (() => {
  const one = String.raw`(?:(?<!\p{L})made\s+in\s+)?${COUNTRY.source}`;
  const run = String.raw`${one}(?:[\s,/&|–—-]*${one})*`;
  const place = String.raw`[\s,/]*(?:[(\[]\s*${run}\s*[)\]]|${run})[\s,/]*`;
  const before = String.raw`(?=[-–—|\uFFFD]\s|[)\]]|$)`;
  return new RegExp(String.raw`(?:\s*[-–—|\uFFFD])?${place}${before}|${place}`, "giu");
})();
/** Packs at the very end ("15/Box (10/Case)") are no size to cut at. */
const LAST_PACK = /(?:[\s(]*\d+\s*\/\s*\p{L}*\)?)+$/u;
const UNITS =
  "(?:ct|cnt|count|pk|pack|pc|piece|ml|mg|gm?|gram|kg|oz|lb|in|inch|ft|k|mm|cm|qt|gal|pt|puff|case|box|gallon|quart|pint|ounce|pound|foot|feet|liter)";
const UNIT = new RegExp(`^${UNITS}(?:e?s)?$`);
const NUMBER_AND_UNIT = new RegExp(`(\\d)[\\s-]*(${UNITS})(?:e?s)?(?![\\p{L}\\p{N}])`, "gu");
/** A number without a unit, and the word behind it: "5 Sacks", "1/2-yard". It may be a measure. */
const NUMBER_AND_WORD = /(?<![\p{L}\p{N}])\d[\d.,/]*(?:[\s(]+|-)(\p{L}+)/gu;
/** Sizes, models and kinds of goods: each makes a line of its own. */
const KEEPS_APART = new RegExp(
  String.raw`^(?:${COUNTRIES}|\+|\p{L}\+?|plus|pro|max|ultra|mini|nixodine|nicotine|extra|x+-?(?:[sl]|small|large)|small|med(?:ium)?|large|kit|pod|battery|batteries|device|refill|cartridge|charger|jar|bag|bottle|tub|coil|tank|tip|tray|display|sample|tablet|prime|slim|lite|i{2,3}|iv|vi{1,3}|ix)s?$`,
  "u",
);
/** A size or strength only beside the right word, else a flavor: "King Size", but "Mango King" and "Double Apple". */
const SIZE_NOUN = /^(?:strength|size|wide)$/;
/** Another product when no other word stands there: "Bowl", but "Fruit Bowl" and "Double Apple". */
const ALONE = /^(?:king|light|single|double|triple|bowl|electric|infused|shot)s?$/;
const MAYBE_SIZE = /^(?:king|light|regular)s?$/;
const SHADE = /^(?:red|blue|gold|silver|green|black|white|menthol)$/;
/** Words that turn the meaning of the next word, or of the last one: "Zero Nicotine", "Nicotine-Free". */
const TURNS = /^(?:zero|non?|none|not|without|low|less|free|0(?:\.0+)?(?:%|mg)?)$/;
const PACK_COUNT = /^\d+(?:ct|cnt|count|pk|pack|pc|piece|case|box)$/;
const hasNumber = (word: string): boolean => /\p{N}/u.test(word);

const joinUnits = (text: string): string =>
  text.normalize("NFC").toLowerCase().replace(NUMBER_AND_UNIT, "$1$2");

/** The text as it is, but for capitals, brackets, a dash or comma before a space, and "5-CT", "5 ct", "5CTS". */
const textOf = (text: string): string =>
  joinUnits(text)
    .replace(/(?:[\s()]|[-–—|\uFFFD,;:](?=[\s)]|$))+/g, " ")
    .trim();

/** Its words; "Z-Pop" is one. */
const wordsOf = (text: string): string[] =>
  textOf(text).match(/\p{L}-\p{L}{2,}|[\p{L}\p{N}]+(?:[.,'’][\p{L}\p{N}]+)*[+"”]?/gu) ?? [];

/** Where a name's flavor begins: at the last dash, else after the last number with a plain word behind it. */
function flavorAt(name: string): number {
  const dash = LAST_DASH.exec(name);
  if (dash) return dash.index;
  const parts = name.replace(LAST_PACK, "").split(" ");
  const isPlain = (w: string) => !hasNumber(w) && !UNIT.test(w) && !KEEPS_APART.test(w);
  let n = parts.length - 1;
  while (n > 0 && !wordsOf(parts[n]).some(isPlain)) n--;
  while (n > 0 && !hasNumber(parts[n - 1])) n--;
  while (n > 0 && UNIT.test(parts[n].toLowerCase())) n++;
  return parts.slice(0, n).join(" ").length;
}

/** The name past its countries, and those, each once. */
function withoutCountry(name: string): [string, string?] {
  const found = new Map([...name.matchAll(COUNTRY)].map(([c]) => [c.toLowerCase(), c]));
  if (!found.size) return [name];
  const rest = name.replace(COUNTRY_PLACE, " ").replace(/(?<=[(\[])[\s–—-]+|\s+(?=[)\]])/g, "");
  return [rest, [...found.values()].join(", ")];
}

/** "Acme Kit 30K Mint 5-CT" is the line "Acme Kit 30K 5CT" and the flavor "Mint 5-CT". Null = no idea. */
function splitName(raw: string, country?: string) {
  const name = raw
    .replace(BARCODE, " ")
    .replace(/\s+/g, " ")
    .replace(/[\s:-]+$/, "")
    .trim();
  const cut = flavorAt(name);
  const start = name.slice(0, cut);
  const words = wordsOf(start);
  if (!words.some((w) => /^\p{L}{2}/u.test(w) && !UNIT.test(w))) return null;
  const flavor = name.slice(cut).replace(/^\s*[-–—|\uFFFD]?\s+/, "");
  // a number keeps its sign, point and unit: whatever differs there or in the beginning is another line
  const all = textOf(flavor)
    .split(" ")
    .flatMap((w) => (hasNumber(w) || UNIT.test(w) ? w : wordsOf(w)));
  const isKept = (w = "") => !hasNumber(w) && (UNIT.test(w) || KEEPS_APART.test(w));
  const isTurn = (w: string, i: number) =>
    TURNS.test(w) &&
    ((w !== "free" && isKept(all[i + 1])) || (/free|less/.test(w) && isKept(all[i - 1])));
  // the words first, right behind the beginning: "Nimbus 5000 0 Nicotine Mint 5ct" is cut after the 0
  const isAlone = all.filter((w) => !hasNumber(w) && !UNIT.test(w)).length === 1;
  const isSize = (w: string, i: number) =>
    (isAlone && ALONE.test(w)) ||
    [w, all[i + 1] ?? ""].some((x) => SIZE_NOUN.test(x)) ||
    (MAYBE_SIZE.test(w) &&
      ((!w.startsWith("light") && SHADE.test(all[i + 1] ?? "")) || // "Light Blue" is a flavor
        [all[i - 1], all[i + 1]].some((x = "") => isKept(x) || MAYBE_SIZE.test(x))));
  const isWord = (w: string, i: number) => isTurn(w, i) || isKept(w) || isSize(w, i);
  const more = [...all.filter(isWord), ...all.filter((w, i) => hasNumber(w) && !isWord(w, i))];
  return { key: textOf([start, ...more].join(" ")), name, start, more, flavor, country };
}

/** The flavor a whole product name ends with ("Acme Bar 15K China - Mint" is "Mint"). Null = no idea. */
export const flavorInName = (name: string): string | null =>
  splitName(...withoutCountry(name))?.flavor || null;

const wordsAfterNumbers = (name: string): string =>
  [...joinUnits(name).matchAll(NUMBER_AND_WORD)].map((m) => m[1]).join(" ");

/** The value most of them have; the first one of two that are even. */
function mostUsed<T>(values: T[]): T {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

type Member<P> = NonNullable<ReturnType<typeof splitName>> & { p: P; line: string };

/** The products of no linked family, by what their names say without the flavor. */
function groupByStart<P extends FamilyProduct>(
  products: Iterable<P>,
  read: (name: string) => ReturnType<typeof splitName>,
): Map<string, Member<P>[]> {
  const all = [...products];
  const parents = new Set(all.map((p) => p.parentProductId));
  const groups = new Map<string, Member<P>[]>();
  for (const p of all) {
    const split = p.parentProductId || parents.has(p.id) ? null : read(p.name);
    if (!split) continue;
    const line = [split.start, ...split.more.map((w) => w.toUpperCase())].join(" ");
    const group = groups.get(split.key) ?? [];
    groups.set(split.key, group);
    group.push({ ...split, p, line });
  }
  return groups;
}

/** The group's name as most of them write it, and one's text: its flavor, or its whole name when it begins another way. */
function titleOf<P>(base: Member<P>[]) {
  const name = mostUsed(base.map((m) => m.line));
  const start = same(base.find((m) => m.line === name)!.start);
  const textOfOne = (m: Member<P>) => (same(m.start) === start && m.flavor) || m.name;
  return {
    name,
    flavorOf: (m: Member<P>) => textOfOne(m) + (m.country ? ` (${m.country})` : ""),
  };
}

/** "Acme 32PK": what follows is the product itself, no flavor. */
const isBrandOnly = (title: string): boolean =>
  wordsOf(title.replace(LAST_PACK, "")).filter((w) => !PACK_COUNT.test(w)).length < 2;

/**
 * W-3657: the flavors of one product that no parent links, by product id: names that differ only in their flavor.
 * For a question a person answers ("Make the other 5 $12.00"), never for a sum.
 */
export function flavorGroups(
  products: ReadonlyArray<FamilyProduct>,
): Map<string, { key: string; name: string; flavor: string }> {
  const out = new Map<string, { key: string; name: string; flavor: string }>();
  for (const [key, all] of groupByStart(
    new Map(products.map((p) => [p.id, p])).values(),
    splitName, // the same price for a product from elsewhere is not asked: it can have its own
  )) {
    if (all.length < 2 || !hasNumber(key) || isBrandOnly(key)) continue;
    const { name, flavorOf } = titleOf(all);
    for (const m of all) out.set(m.p.id, { key: `name:${key}`, name, flavor: flavorOf(m) });
  }
  return out;
}

/** What to check before a line is ticked; `odd`: the flavors that differ from most of the line. */
export interface ProductLineDoubt {
  why: "price" | "pack" | "word" | "words" | "turn" | "size" | "brand" | "two";
  odd: string[];
}

/**
 * The lines worth offering, the biggest first: two or more names that are the same without their flavor, at
 * least one of them in no line yet. `products` are the new ones, `known` that a person confirmed the line before.
 * `text` is what the card shows: the flavor, or the whole name when its beginning is typed another way.
 */
export function findProductLines<
  P extends FamilyProduct & { pricePerUnit?: unknown; unitsPerBox?: unknown },
>(catalog: ReadonlyArray<P>, picked: ReadonlyArray<ProductLine>) {
  const lineOf = lineByProduct(picked);
  const isNew = ({ p }: Member<P>) => !lineOf.has(same(p.name));
  return [...groupByStart(catalog, (name) => splitName(...withoutCountry(name))).values()]
    .flatMap((all) => {
      if (all.length < 2 || !all.some(isNew)) return [];
      const known = all.every(isNew) ? undefined : lineByStart(picked).get(all[0].key);
      // a saved line is measured by what a person confirmed: many new products can't become the usual
      const base = known ? all.filter((m) => !isNew(m)) : all;
      const { name, flavorOf } = titleOf(base);
      const fresh = all.filter(isNew).map((m) => ({ ...m, text: flavorOf(m) }));
      const oddBy = (of: (p: P) => unknown) => {
        const usual = mostUsed(base.map(({ p }) => of(p)));
        return fresh.filter(({ p }) => of(p) !== usual).map((f) => f.text);
      };
      const words = oddBy((p) => wordsAfterNumbers(withoutCountry(p.name)[0]));
      // a word of a flavor in the title may mean the opposite there ("Reduced Nicotine", "Jar Excluded")
      const saysWord = ({ more }: Member<P>) =>
        /\p{L}/u.test(more.join("|").replace(NUMBER_AND_UNIT, "$1")); // more than a measure ("5ct")
      // a word every product has and the title doesn't, "Not Included": then all of them are odd
      const shown = new Set(wordsOf(name));
      const isLeftOut = wordsOf(all[0].name).some(
        (w) => !shown.has(w) && all.every((m) => wordsOf(m.name).includes(w)),
      );
      const claimed = fresh.filter((m) => isLeftOut || saysWord(m)).map((m) => m.text);
      const isMost = (odd: string[]) => odd.length * 2 >= all.length; // naming most of the line says nothing
      const doubts: ProductLineDoubt[] = [
        { why: "price", odd: oddBy((p) => Number(p.pricePerUnit ?? 1)) } as const,
        { why: "pack", odd: oddBy((p) => Number(p.unitsPerBox ?? 1)) } as const,
        { why: "word", odd: isMost(words) ? [] : words } as const,
      ].filter((d) => d.odd.length);
      if (isMost(words)) doubts.push({ why: "words", odd: [] });
      if (claimed.length) doubts.push({ why: "turn", odd: isMost(claimed) ? [] : claimed });
      if (!known && !hasNumber(name)) doubts.push({ why: "size", odd: [] });
      else if (!known && isBrandOnly(name)) doubts.push({ why: "brand", odd: [] });
      if (!known && all.length < 3) doubts.push({ why: "two", odd: [] });
      const products = fresh
        .map(({ p, text }) => ({ name: p.name, text }))
        .sort((a, b) => a.text.localeCompare(b.text));
      return [{ name: known ?? name, known: !!known, products, doubts }];
    })
    .sort((a, b) => b.products.length - a.products.length);
}
