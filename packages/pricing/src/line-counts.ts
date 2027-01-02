import { legacyLinePieces } from "./legacy-line-pieces";
import { unitLineCount } from "./unit-line-count";
import { INVARIANT_UNIT_WORDS, plural, unitWords } from "./unit-words";

/**
 * W-1185: the ONE count of an order's or invoice's lines and units ("12 lines · 30 boxes · 6 pcs").
 * Web (invoice, order, builder, till), the invoice PDF and the invoice email all import this; there
 * are no copies. Counts only, no money maths. Boxes and pieces are NEVER added together: a boxed
 * line contributes its boxes and its loose pieces separately, a named unit ("Case") counts in its
 * own word, and a plain line counts in its own selling unit.
 *
 * Fields are `unknown` so every line shape fits (numbers, Decimal-as-string JSON, till snapshots).
 */
export interface CountableLine {
  qty?: unknown;
  boxes?: unknown;
  pieces?: unknown;
  unitsPerBox?: unknown;
  /** units_v1 named selling unit ("Case", "Pallet"): stored boxes = count, qty in pieces; a part unit also has loose pieces. */
  unitLabel?: string | null;
  /** A form line's pieces per `unitLabel` unit, where it has no `unitsPerBox`. */
  unitFactor?: unknown;
  /** The product's own pack / base words (till snapshot). */
  packLabel?: string | null;
  baseLabel?: string | null;
  /** The selling unit of an unboxed line ("each", "bottle", "kg"). */
  unit?: string | null;
  product?: { unit?: string | null; unitsPerBox?: unknown } | null;
  /** A system-written line (the NSF bounce fee): never goods, never counted. */
  systemKind?: string | null;
}

/** `word` is the singular, lower-case form ("box", "pc", "case", "bottle"). */
export interface UnitCount {
  word: string;
  count: number;
}

export interface LineCounts {
  lines: number;
  boxes: number;
  pieces: number;
  byUnit: UnitCount[];
}

const BOX = "box";
const PIECE = "pc";
const SEPARATOR = " · ";
export const GENERIC_PIECE = /^(each|ea|piece|pc|unit)s?$/i;
const BOX_LIKE = /^box(es)?$/i;

const num = (v: unknown): number => Number(v ?? 0) || 0;

/**
 * The singular, lower-case form of a free-text unit word: the inverse of `pluralize`, so a tenant's
 * "Cases", "Pcs" or "pc." lands in the same bucket as "Case", "Pc" and "pc". A trailing "." goes
 * first; an invariant word stays; "...ies" -> "...y"; "...(ch|sh|x|z)es" -> strip "es"; "...ss"
 * stays; a two-letter word stays; any other "...s" -> strip "s".
 */
export function singularOf(word: string): string {
  const w = word.trim().replace(/\.$/, "").trim().toLowerCase();
  // A two-letter word is an abbreviation ("cs", "ea", "kg"), never a plural.
  if (w.length <= 2 || INVARIANT_UNIT_WORDS.has(w) || w.endsWith("ss")) return w;
  if (w.endsWith("ies") && w.length > 3) return `${w.slice(0, -3)}y`;
  if (/(ch|sh|x|z)es$/.test(w)) return w.slice(0, -2);
  return w.endsWith("s") ? w.slice(0, -1) : w;
}

/** A label's counting word: generic piece words fold into "pc", box words into "box". */
function wordOf(label: string | null | undefined): string {
  const t = singularOf(label ?? "");
  if (!t || GENERIC_PIECE.test(t)) return PIECE;
  if (BOX_LIKE.test(t)) return BOX;
  return t;
}

export function summarizeLineCounts(lines: ReadonlyArray<CountableLine>): LineCounts {
  const buckets = new Map<string, number>();
  // Words that name a pack (a named unit, a boxed line's pack word): they print before the other words.
  const packWords = new Set<string>();
  let counted = 0;
  for (const li of lines) {
    // A system line (the NSF bounce fee) is a charge, not goods.
    if (li.systemKind != null && String(li.systemKind).trim() !== "") continue;
    let added = false;
    const add = (word: string, n: number) => {
      if (!(n > 0)) return;
      buckets.set(word, (buckets.get(word) ?? 0) + n);
      added = true;
    };
    // A named-unit line stores boxes=count (a part unit also loose pieces), so it is checked
    // BEFORE the boxed branch and counted in its own unit.
    const named = (li.unitLabel ?? "").trim();
    if (named) {
      // A part Case (SA-178) stores boxes=Cases and loose pieces: each counts in its own word.
      const loose = num(li.pieces);
      add(PIECE, loose);
      const count = loose > 0 ? num(li.boxes) : unitLineCount(li);
      packWords.add(wordOf(named));
      if (count != null) add(wordOf(named), count);
      else {
        // No safe count. Raw qty is base pieces (qty = count x factor), so reading it as the count
        // is the 12x class unitLineCount's doc warns about; only a factor of 1 (or none) makes
        // qty the count. Otherwise the line is counted and no unit is claimed.
        const factor = li.unitsPerBox == null ? null : Number(li.unitsPerBox);
        if (factor == null || factor === 1) add(wordOf(named), num(li.qty));
        else if (num(li.qty) > 0) added = true;
      }
    } else if (li.boxes != null || li.pieces != null) {
      const pack = singularOf(li.packLabel ?? "");
      const base = singularOf(li.baseLabel ?? "");
      if (pack && !BOX_LIKE.test(pack)) packWords.add(pack);
      add(!pack || BOX_LIKE.test(pack) ? BOX : pack, num(li.boxes));
      add(!base || GENERIC_PIECE.test(base) ? PIECE : base, num(li.pieces));
    } else {
      // A plain line counts in its own selling unit (`unit` / live `product.unit`); baseLabel names
      // only the pieces of a boxed line, above.
      add(wordOf(li.unit ?? li.product?.unit), num(li.qty));
    }
    if (added) counted += 1;
  }
  // Tiers, never line order, so the builder, the till, the invoice page, the PDF and the email read
  // alike: box; pack words (named units, a boxed line's pack word); every other word; pcs last.
  // Within a tier, alphabetical by the singular word.
  const tier = (w: string) => (packWords.has(w) ? 0 : 1);
  const others = [...buckets]
    .filter(([w]) => w !== BOX && w !== PIECE)
    .sort(([a], [b]) => tier(a) - tier(b) || (a < b ? -1 : a > b ? 1 : 0));
  const ordered: Array<[string, number]> = [];
  const boxes = buckets.get(BOX) ?? 0;
  const pieces = buckets.get(PIECE) ?? 0;
  if (boxes > 0) ordered.push([BOX, boxes]);
  ordered.push(...others);
  if (pieces > 0) ordered.push([PIECE, pieces]);
  return {
    lines: counted,
    boxes,
    pieces,
    byUnit: ordered.map(([word, count]) => ({ word, count })),
  };
}

/** No box/piece split and no unit name. */
const isBareLine = (li: CountableLine): boolean =>
  li.boxes == null && li.pieces == null && !(li.unitLabel ?? "").trim();

/**
 * A line with no split and no unit name of a product sold in packs (as sold, or now): its qty may count
 * boxes (Edit order before W-2776) or pieces, so no total may claim either. The unit "box" settles it
 * only when the line was packed: the product's word may have changed since.
 */
function isUnclearLine(li: CountableLine): boolean {
  if (!(num(li.qty) > 0)) return false;
  const packed = num(li.unitsPerBox) > 1;
  const boxed = packed || num(li.product?.unitsPerBox) > 1;
  return isBareLine(li) && boxed && !(packed && wordOf(li.unit ?? li.product?.unit) === BOX);
}

/** W-2776: the ORDER's reading of an unclear line, the same as its own row's: the qty counts boxes. */
export function boxesIfUnclear<L extends CountableLine>(li: L): L {
  // W-3985: a line's own 1 says pieces
  return num(li.unitsPerBox) !== 1 && isUnclearLine(li) ? { ...li, boxes: li.qty, pieces: 0 } : li;
}

/** "1 line", "12 lines", "0 lines". */
export function formatLineWord(n: number): string {
  return n === 1 ? "1 line" : `${n} lines`;
}

/** A quantity, not money: up to 3 decimals like the qty column, trailing zeros dropped. */
function shown(n: number): string {
  return String(Number.isInteger(n) ? n : Math.round(n * 1000) / 1000);
}

function wordFor(word: string, n: number): string {
  const words = unitWords();
  if (word === BOX) return words.packFor(n);
  if (word === PIECE) return words.baseShortFor(n);
  return plural(word, n);
}

/** "30 boxes · 6 pcs"; "" when nothing was counted. */
export function formatUnitCounts(c: LineCounts): string {
  return c.byUnit.map((u) => `${shown(u.count)} ${wordFor(u.word, u.count)}`).join(SEPARATOR);
}

/** "12 lines · 30 boxes · 6 pcs"; "0 lines" when empty. */
export function formatLineCounts(c: LineCounts): string {
  const units = formatUnitCounts(c);
  const lines = formatLineWord(c.lines);
  return units ? `${lines}${SEPARATOR}${units}` : lines;
}

/**
 * An invoice's count: the same words the builder, the order page and the till print. A boxed line
 * reads its sale-time `packLabel` / `baseLabel`, a named unit its own word, and a plain line its
 * OWN selling unit: `unit`, else the live `product.unit` (drafts and issued invoices alike), else
 * pieces (a manual line, or a generic word). Known seam: an issued line reads the LIVE unit, so a
 * catalog unit edit shows on a reprint; a later step snapshots product.unit at issue (no field yet).
 * A system line (the NSF fee) is skipped. One unclear line (W-2776) and the row shows the lines only.
 */
export function formatInvoiceLineCounts(items: ReadonlyArray<CountableLine>): string {
  const counts = summarizeLineCounts(
    items.map(
      ({
        qty,
        boxes,
        pieces,
        unitsPerBox,
        unitLabel,
        packLabel,
        baseLabel,
        unit,
        product,
        systemKind,
      }) => ({
        qty,
        boxes,
        pieces,
        unitsPerBox,
        unitLabel,
        packLabel,
        baseLabel,
        unit,
        product: { unit: product?.unit, unitsPerBox: product?.unitsPerBox },
        systemKind,
      }),
    ),
  );
  return items.some(isUnclearLine) ? formatLineWord(counts.lines) : formatLineCounts(counts);
}

/** W-2719: the product family a line counts under. */
export interface LineFamily {
  key: string;
  name: string;
}

export interface FamilyRow extends LineFamily {
  lines: number;
  /** "25 pcs" ("25 cans") when every line is surely pieces of one word, else today's unit words ("3 cases", "2.5 kg"). */
  headline: string;
  /** The boxes and loose pieces under a total; null when they say nothing more. */
  detail: string | null;
  /** A line here doesn't say boxes or pieces, so the headline is "Qty 8" or "3 lines", never a total. */
  unclear?: true;
}

/** The STORED qty and the word it counts in, only when it is surely a piece count; else null. */
function surePieces(li: CountableLine): { word: string; count: number } | null {
  if ((li.unitLabel ?? "").trim()) return null;
  const split = li.boxes != null || li.pieces != null;
  const word = wordOf(split ? li.baseLabel : (li.unit ?? li.product?.unit));
  const read = legacyLinePieces(
    {
      qty: Number(li.qty),
      boxes: split ? num(li.boxes) : null,
      pieces: split ? num(li.pieces) : null,
    },
    null,
    // omitted when the pack size was not read: never a guess
    { productPackNow: li.product?.unitsPerBox as number | null | undefined },
  );
  return "pieces" in read ? { word, count: read.pieces } : null;
}

/**
 * W-2719: one row per product family, in first-seen order; lines with no product go in one last row,
 * "Other lines", so the rows add up to the line count. `familyOf`: null = no product, undefined = a
 * product whose family isn't known, which empties the answer (a short total is worse than none).
 * Empty too unless some family has two or more counted lines, or `singles` asks for every row.
 * An unclear line marks its own row only.
 */
export function summarizeByFamily<L extends CountableLine>(
  lines: ReadonlyArray<L>,
  familyOf: (line: L) => LineFamily | null | undefined,
  singles = false,
): FamilyRow[] {
  const groups = new Map<string, { name: string; lines: L[]; unclear?: true }>();
  const loose: L[] = [];
  for (const li of lines) {
    // a many-piece unit a business named "Unit" or "Each" would count as that many single pieces
    const named = (li.unitLabel ?? "").trim();
    const size = li.unitsPerBox ?? li.unitFactor;
    const manyPieces = named && wordOf(named) === PIECE && (size == null || num(size) !== 1);
    const counted = summarizeLineCounts([li]).byUnit.length > 0;
    // a system line or an emptied row
    if (!counted && (!(num(li.qty) > 0) || String(li.systemKind ?? "").trim())) continue;
    const fam = familyOf(li);
    // a product read without a name for its row isn't known either
    if (fam === undefined || (fam && fam.name == null)) return [];
    if (fam === null) loose.push(li);
    else {
      const g = groups.get(fam.key) ?? { name: fam.name, lines: [] };
      g.lines.push(li);
      // a quantity nothing counted would make the total short
      if (manyPieces || !counted || isUnclearLine(li)) g.unclear = true;
      groups.set(fam.key, g);
    }
  }
  if (!singles && ![...groups.values()].some((g) => g.lines.length > 1)) return [];
  const rows = [...groups].map(([key, g]): FamilyRow => {
    if (g.unclear) {
      // all sold in packs of 1: the Qty column has one meaning, so its sum is whole
      const packOf1 = g.lines.every((l) => isBareLine(l) && num(l.unitsPerBox) === 1);
      const headline = packOf1
        ? `Qty ${shown(g.lines.reduce((s, l) => s + num(l.qty), 0))}`
        : formatLineWord(g.lines.length);
      return { key, name: g.name, lines: g.lines.length, headline, detail: null, unclear: true };
    }
    const counts = summarizeLineCounts(g.lines);
    const words = formatUnitCounts(counts);
    const each = g.lines.map(surePieces);
    // one total only when every line counts in the same word ("25 cans"); mixed words stay apart
    const word = each[0]?.word;
    const total = each.every((e) => e && e.word === word)
      ? each.reduce((s, e) => s + e!.count, 0)
      : null;
    const headline =
      total == null
        ? words
        : formatUnitCounts({ ...counts, byUnit: [{ word: word!, count: total }] });
    const detail = headline === words ? null : words;
    return { key, name: g.name, lines: counts.lines, headline, detail };
  });
  if (loose.length) {
    const count = loose.length;
    rows.push({
      key: "",
      name: "Other lines",
      lines: count,
      // W-2703: a typed charge or a delivery fee has no pieces
      headline: formatLineWord(count),
      detail: null,
    });
  }
  return rows;
}
