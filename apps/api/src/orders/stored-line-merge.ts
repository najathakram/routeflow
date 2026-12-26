/**
 * SA-841 (#1493 B753 + #1400 B207): the ONE rule for adding qty to an EXISTING stored order line.
 *
 * Every server path that adds to a stored line converts BOTH sides to pieces at the line's OWN resolved pack before
 * summing, through this helper. Three cores re-decided the denomination on their own (B47, B199, B207, B753, B776 are
 * one class); a new merge path now makes one call here, and `stored-line-merge.pin.spec.ts` fails on a new bypass.
 *
 * Pure: no money inside. Callers keep `computeLineSubtotal` at the line's AGREED unitPrice with the result's
 * boxes/pieces/pack (never qty x unitPrice on a boxed line), plus `rescaleBogoFreeUnits` on whole units.
 */
import { normalizeBoxesPieces, packFromOwnSplit } from "@routeflow/pricing";
import { markOwnPack } from "../products/pack-history";
import { resolveLinePack } from "./merge-pack-resolve";

export interface StoredLineShape {
  qty: number;
  boxes: number | null;
  pieces: number | null;
  unitsPerBox: number | null;
}

export interface StoredLineAdd {
  qty: number;
  boxes?: number | null;
  pieces?: number | null;
}

export interface MergeIntoStoredLineArgs {
  line: StoredLineShape;
  add: StoredLineAdd;
  /** How a BARE add qty (no split sent) is read: selling units (x the live pack) or loose pieces (staff scan, REG-B199). */
  bare: "sellingUnits" | "pieces";
  /** `keep`: an in-place update (a box-unaware line stays box-unaware, SA-104). `split`: a replaceAll rebuild (B47 shape). */
  output: "keep" | "split";
  /** The product's live pack. Read ONLY when the line has no pack of its own. */
  livePack: number;
}

export type MergeIntoStoredLineResult =
  | {
      ok: true;
      qty: number;
      boxes: number | null;
      pieces: number | null;
      unitsPerBox: number | null;
      /** The pack the line was resolved at (its own, else live). */
      pack: number;
      /** What was added, in the line's own unit: boxes on a kept box-unaware line, else pieces (DeliveryMutation.qty). */
      addInLineUnit: number;
      /** True when the line had no pack of its own and the live pack was used: the caller warns and counts. */
      usedLivePack: boolean;
    }
  | {
      ok: false;
      reason: "PACK_MISMATCH" | "LOOSE_INTO_BOX_UNAWARE" | "BOXED_INTO_UNPACKAGED" | "EMPTY_ADD";
      linePack: number;
      addPack: number | null;
    };

const int = (v: unknown): number => Math.trunc(Number(v ?? 0)) || 0;

export function mergeIntoStoredLine(args: MergeIntoStoredLineArgs): MergeIntoStoredLineResult {
  const { line, add, bare, output } = args;
  const livePack = int(args.livePack);
  // 1. the line's own pack: its unitsPerBox snapshot, else its own split, else live (box-unaware lines only)
  const { pack, usedLivePack } = resolveLinePack(line, livePack);
  const lineIsSplit = line.boxes != null;

  // 2. the incoming add, in pieces
  const sentSplit = add.boxes != null || add.pieces != null;
  let addPieces: number;
  if (sentSplit) {
    const addBoxes = int(add.boxes);
    const addLoose = int(add.pieces);
    if (addBoxes >= 1) {
      if (!(pack > 1))
        return { ok: false, reason: "BOXED_INTO_UNPACKAGED", linePack: pack, addPack: null };
      const filed = packFromOwnSplit({ qty: Number(add.qty), boxes: addBoxes, pieces: addLoose });
      if (filed != null && filed !== pack) {
        return { ok: false, reason: "PACK_MISMATCH", linePack: pack, addPack: filed };
      }
    }
    // the normalizeBoxesPieces contract: a sent split wins over its qty only when there IS a pack; with none, the qty
    // is the count (the driver app files every non-boxed add as {qty: N, boxes: 0, pieces: 0}; reading its split
    // would add 0 and bill nothing for N items handed over).
    addPieces = pack > 1 ? addBoxes * pack + addLoose : Number(add.qty);
  } else if (bare === "sellingUnits") {
    // SA-104a(3): a bare selling unit is a box at the LIVE pack; a box-aware line priced at another pack refuses
    if (pack > 1 && !usedLivePack && livePack !== pack) {
      return {
        ok: false,
        reason: "PACK_MISMATCH",
        linePack: pack,
        addPack: livePack > 1 ? livePack : null,
      };
    }
    addPieces = pack > 1 ? Number(add.qty) * pack : Number(add.qty); // B661-sweep: SA-841's one bare-unit conversion
  } else {
    addPieces = Number(add.qty);
  }

  // A negative or NaN add qty lands here too (EMPTY_ADD). Callers validate qty upstream: the at-stop add 400s on
  // qty <= 0, mergeBoxedContributions throws MERGE_CONTRIBUTION_QTY_INVALID, and the order DTOs carry @Min.
  // MUST-1b: an add that resolves to no pieces is ambiguous (e.g. {qty N, boxes 0, pieces 0} at a pack > 1, from a
  // stale client or a product unboxed since the line was sold). Fail closed: never an ok with nothing added, which
  // would approve the change, record "Added 0" and bill nothing for the goods handed over.
  if (!(addPieces > 0)) return { ok: false, reason: "EMPTY_ADD", linePack: pack, addPack: null };

  // 3. no pack: a plain sum
  if (!(pack > 1)) {
    return {
      ok: true,
      qty: Number(line.qty) + addPieces,
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      pack,
      addInLineUnit: addPieces,
      usedLivePack,
    };
  }

  // 4. a box-aware line: re-split the pieces total at its own pack
  if (lineIsSplit) {
    const s = normalizeBoxesPieces({ qty: Number(line.qty) + addPieces, unitsPerBox: pack });
    return { ok: true, ...s, unitsPerBox: pack, pack, addInLineUnit: addPieces, usedLivePack };
  }

  // 5. a box-unaware line (qty is a box count)
  if (output === "keep") {
    // SA-104: never promoted in place; it gains whole boxes only
    if (addPieces % pack !== 0) {
      return { ok: false, reason: "LOOSE_INTO_BOX_UNAWARE", linePack: pack, addPack: null };
    }
    const addBoxes = addPieces / pack;
    return {
      ok: true,
      qty: Number(line.qty) + addBoxes,
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      pack,
      addInLineUnit: addBoxes,
      usedLivePack,
    };
  }
  // `split`: a replaceAll rebuild re-derives every line anyway (B47): boxes to pieces, then normalize at the pack
  // B661-sweep: SA-841's one box-unaware-line conversion (a replaceAll rebuild re-derives the line anyway)
  const s = normalizeBoxesPieces({ qty: Number(line.qty) * pack + addPieces, unitsPerBox: pack });
  return { ok: true, ...s, unitsPerBox: pack, pack, addInLineUnit: addPieces, usedLivePack };
}

/**
 * The at-stop add's target: `pickHeldMergeTarget` over the held lines of the size this add is sold in. W-3008: a plain line
 * sold before the product's pack changed is of another size, so the add opens its own line; also when such a line was set
 * aside and the one left can't take the add. A count with 0 boxes and 0 pieces is refused as before. `product` was read
 * before this.
 */
export async function heldMergeTarget(
  tx: any,
  held: readonly any[],
  product: { id: string; unitsPerBox: unknown },
  add: StoredLineAdd,
): Promise<{ id: string } | undefined> {
  const livePack = Number(product.unitsPerBox ?? 0);
  const lines = held.filter((h) => h.productId === product.id).map((h) => ({ ...h }));
  await markOwnPack(tx, lines, new Map([[product.id, livePack]]));
  const emptySplit = add.boxes != null && int(add.boxes) === 0 && int(add.pieces) === 0;
  const sameSize = lines.filter(
    (h) => (h.ownPack == null && h.soldPack == null) || (emptySplit && livePack > 1),
  );
  const target = pickHeldMergeTarget(sameSize, product.id, add, livePack);
  if (!target || sameSize.length === lines.length) return target;
  const { ok } = mergeIntoStoredLine({
    line: target,
    add,
    bare: "sellingUnits",
    output: "keep",
    livePack,
  });
  return ok ? target : undefined;
}

/**
 * SA-841 §2 P1 / SA-124b: which held line an at-stop add merges into. Candidates are the product's live, undelivered
 * lines; the target is picked by unit (a plain add prefers a line with no unit label), then by resolved pack (the line
 * whose own pack equals the pack the add was filed at). W-3100: with only lines of an older pack there is no target, and
 * the add opens its own line, except:
 * - boxes filed at a pack that is not the product's today, or that contradict their own count, fall to the first
 *   candidate (the door and the helper refuse them, so the fallback fails closed);
 * - loose pieces join the box line at its pack and price: the request does not store the pack they were filed at;
 * - a count with an empty split (0 boxes, 0 pieces) falls to the first candidate, which refuses it (EMPTY_ADD). With no
 *   pack today it is a real add of singles and opens its own line.
 *
 * The unit is only a PREFERENCE here, never a hard key: a door add carries no unit label, and unit-aware (Case) adds
 * at the door are deferred (B649); `assertChangeTargetAllowed` refuses a unit-aware target before this runs.
 */
export function pickHeldMergeTarget<
  H extends StoredLineShape & {
    id: string;
    productId: string | null;
    status: string;
    deliveredQty: unknown;
    unitLabel?: string | null;
  },
>(held: readonly H[], productId: string, add: StoredLineAdd, livePack: number): H | undefined {
  const candidates = held.filter(
    (h) => h.productId === productId && h.status !== "CANCELLED" && Number(h.deliveredQty) === 0,
  );
  const packOf = (n: number) => (n > 1 ? n : 0);
  const today = packOf(int(livePack));
  const filed = packFromOwnSplit({ qty: Number(add.qty), boxes: add.boxes, pieces: add.pieces });
  const sameUnit = candidates.filter((h) => !h.unitLabel);
  const pool = sameUnit.length > 0 ? sameUnit : candidates;
  const packOfLine = (h: H) => packOf(resolveLinePack(h, int(livePack)).pack);
  const boxes = int(add.boxes);
  const loose = boxes === 0 && int(add.pieces) > 0;
  const emptySplit =
    (add.boxes != null || add.pieces != null) && boxes === 0 && int(add.pieces) === 0;
  if (loose) {
    // a line that only counts boxes takes whole boxes only: other loose pieces go to a line that knows its boxes
    const target = pool.find((h) => packOfLine(h) === today) ?? pool[0];
    const takes = (h: H) => h.boxes != null || int(add.pieces) % packOfLine(h) === 0;
    if (target && today > 0 && takes(target)) return target;
    return pool.find((h) => h.boxes != null && packOfLine(h) > 0) ?? target;
  }
  return (
    pool.find((h) => packOfLine(h) === (filed ?? today)) ??
    ((emptySplit && today > 0) || (boxes > 0 && filed !== today) ? pool[0] : undefined)
  );
}
