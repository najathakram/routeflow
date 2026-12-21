import type { ProductUnitLevel } from "@routeflow/types";
import {
  derivedPackSplit,
  formatQtySplit,
  packPiecesSplit,
  pendingResolvePlan,
  plural,
} from "@routeflow/pricing";
import { buildUnitOptions, defaultUnitValue, type UnitOption } from "@/lib/unit-options";
import { scanCodeIsShared, scanLevelForHit } from "../scan/useScanCodeHandler";
import { newLineQty } from "../add-line-merge";
import type { OrderedAdd, OrderedQty } from "../order-again";
import { ladderProductOf } from "../use-order-suggestion-actions";

/**
 * W-2475 (money, units): the ONE rule that turns a pasted (code, quantity) into what the order gets. It returns both
 * the preview text and the exact `ordered` argument of the add-line path, so what a row shows is what it adds.
 *
 * A pasted code is a typed code (SA-580): the code's own level decides.
 *  - a plain SKU, or a BOX barcode row: N packs;
 *  - a unit SKU, or a UNIT barcode row on a boxed product: N loose pieces, rolled into packs;
 *  - a SHARED code (both levels): the product's flagged default unit, but only for a staff caller on a tenant with units
 *    on; otherwise (or when the default is the pack) N packs.
 * Writes nothing and reads nothing: the ladder comes in as `units`.
 */

export interface RowUnitInput {
  code: string;
  /** The product as the lookup returned it (barcodes[], scanMatch, unitsPerBox, prices). */
  product: any;
  qty: number;
  /** The price tier the customer buys this product at (orders the ladder's prices only; never added to a line). */
  tier: number;
  isStaff: boolean;
  unitsEnabled: boolean;
  unitsKnown: boolean;
  /** The product's ladder: omitted = not loaded, "failed" = the read failed. */
  units?: readonly ProductUnitLevel[] | "failed";
}

export type RowUnitResult =
  | {
      kind: "ready";
      ordered: OrderedAdd;
      text: string;
      /** The product's own default unit when it differs from what this row adds ("Piece"). */
      usual?: string;
      /** Rows of one product with the same key add to one line, so they are summed (re-resolved at the total). */
      unitKey: string;
    }
  | { kind: "wait" }
  | { kind: "failed" };

const split = ({
  qty,
  boxes,
  pieces,
}: {
  qty: number;
  boxes?: number;
  pieces?: number;
}): OrderedQty => (boxes === undefined && pieces === undefined ? { qty } : { qty, boxes, pieces });

/** Does this row need the product's ladder (a shared code), want it (the usual-unit line), or neither? */
export function ladderNeed(
  i: Pick<RowUnitInput, "code" | "product" | "isStaff" | "unitsEnabled" | "unitsKnown">,
): "none" | "optional" | "required" {
  const plan = pendingResolvePlan({
    isStaff: i.isStaff,
    unitsEnabled: i.unitsEnabled,
    unitsKnown: i.unitsKnown,
  });
  if (plan.plan !== "fetch") return "none";
  return scanCodeIsShared(i.code, i.product) ? "required" : "optional";
}

export function resolveRowUnit(i: RowUnitInput): RowUnitResult {
  const { product, qty } = i;
  const upb: number | undefined = product.unitsPerBox ? Number(product.unitsPerBox) : undefined;
  const plan = pendingResolvePlan({
    isStaff: i.isStaff,
    unitsEnabled: i.unitsEnabled,
    unitsKnown: i.unitsKnown,
  });
  const shared = scanCodeIsShared(i.code, product);

  const pack = (): RowUnitResult & { kind: "ready" } => {
    const q = newLineQty(upb, qty);
    return {
      kind: "ready",
      ordered: { qty: split(q) },
      text: upb
        ? formatQtySplit({ qty: q.qty, boxes: q.boxes, pieces: q.pieces })
        : `${qty} ${product.unit ?? ""}`.trim(),
      unitKey: "pack",
    };
  };
  const pieces = (): RowUnitResult & { kind: "ready" } => {
    if (!upb || upb <= 1) return pack();
    const { qty: total, boxes, pieces: loose } = packPiecesSplit(upb, qty);
    return {
      kind: "ready",
      ordered: { qty: { qty: total, boxes, pieces: loose } },
      text: formatQtySplit({ qty: total, boxes, pieces: loose }),
      unitKey: "pieces",
    };
  };

  // The ladder is read only on the "fetch" plan: a tenant with units off (or a non-staff caller) gets a 403 from it.
  const ladder =
    plan.plan === "fetch" && Array.isArray(i.units)
      ? (i.units as readonly ProductUnitLevel[])
      : null;
  const options = ladder ? buildUnitOptions(ladderProductOf(product), ladder, i.tier) : null;
  const dfltValue = ladder ? defaultUnitValue(ladderProductOf(product), ladder, i.tier) : null;
  const dflt =
    options && dfltValue != null ? options.find((o) => o.value === dfltValue) : undefined;

  if (!shared) {
    const level = scanLevelForHit(i.code, product);
    const row = level === "UNIT" ? pieces() : pack();
    // the usual-unit line: the product's own default when it is not what this row adds (never blocks)
    const addedKind = row.unitKey === "pieces" ? "piece" : "pack";
    if (dflt && dflt.kind !== addedKind) return { ...row, usual: dflt.label };
    return row;
  }

  if (plan.plan === "settle") return pack();
  if (plan.plan === "blocked") return { kind: "wait" };
  if (i.units === "failed") return { kind: "failed" };
  if (!dflt) return i.units === undefined ? { kind: "wait" } : pack();
  if (dflt.kind === "pack") return pack();
  return unitRow(dflt, qty);
}

/** N of a non-pack default unit: a derived base is pack pieces (no unit); a level with its own price is a unit count. */
function unitRow(option: UnitOption, qty: number): RowUnitResult & { kind: "ready" } {
  const derived = derivedPackSplit(option, qty);
  if (derived) {
    const { qty: total, boxes, pieces } = derived;
    return {
      kind: "ready",
      ordered: { qty: { qty: total, boxes, pieces } },
      text: formatQtySplit({ qty: total, boxes, pieces }),
      unitKey: "derived",
    };
  }
  return {
    kind: "ready",
    ordered: { qty: { qty }, unit: option },
    text: `${qty} ${plural(option.label, qty)}`,
    unitKey: `unit:${option.value}`,
  };
}
