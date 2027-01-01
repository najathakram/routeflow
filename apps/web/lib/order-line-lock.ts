import type { ItemUpdate } from "@/lib/api/orders";
import {
  OPERATOR_CORRECT_NOTE,
  fillLockedCopy,
  type LineEditModeFields,
  type LineLockedReason,
} from "@routeflow/types";
import { invoiceLineQtyText, normalizeBoxesPieces, packFromOwnSplit } from "@routeflow/pricing";
import { lineDisplayPack, type OwnPackLine } from "@/lib/line-own-pack";

/**
 * SA-1506 PR-1a: what the edit builder does with a DELIVERED line is the SERVER's answer, carried on every staff line read
 * (`lineEditMode`, decided by `deliveredLineEditMode` in apps/api/src/orders/delivered-line-edit-mode.ts). This file only
 * reads it (L-072: no second rule on the screen):
 *  - LOCKED: on a PARTIALLY_DELIVERED order, no editing control; the line's sentence says why and names the step that exists
 *    (SA-1546 M1: other statuses keep master's screen, the server judges the save);
 *  - CORRECT (an admin): the controls stay (quantity, box split, price, take off) with the correction note; never a swap;
 *  - EDIT: an ordinary line.
 * A response without the field (an older server) falls back to B1234's rule: PARTIALLY_DELIVERED + delivered = locked.
 */
const LEGACY_LOCK_STATUSES: readonly string[] = ["PARTIALLY_DELIVERED"];

/** The B1234 sentence, kept for a line the server locks for ROLE with nothing an admin could do (and an older server). */
export const DELIVERED_LINE_LOCK_HINT =
  "Delivered. This line can't be changed or removed. Add a note if needed.";

/** SA-1408 item 1 (SA-1415): the note on a line an admin may correct. */
export const correctableLineNote = (qty: number | string, unit?: string | null): string =>
  `Delivered: ${qty}${unit ? ` ${unit}` : ""}. Changing this corrects what was delivered. Stock and the invoice update. If goods came back, use Return.`;

/**
 * W-3685: what was delivered, for that note. `deliveredQty` is in pieces on a split or unit line, so it is worded at the
 * line's OWN pack ("2 boxes", "3 Cases + 8 pcs"). A plain line, or one whose pack is not known, keeps its number.
 */
export function deliveredNoteQty(
  li: OwnPackLine & { deliveredQty?: number | string | null },
): number | string {
  const qty = Number(li.deliveredQty ?? 0);
  const boxes = li.boxes == null ? null : Number(li.boxes);
  const pieces = li.pieces == null ? null : Number(li.pieces);
  if (!li.unitLabel && boxes == null && pieces == null) return qty;
  const pack = li.unitLabel
    ? Number(li.unitsPerBox ?? packFromOwnSplit({ qty: Number(li.qty), boxes, pieces }))
    : lineDisplayPack(li);
  if (!pack || !Number.isInteger(qty)) return qty;
  const split = normalizeBoxesPieces({ qty, unitsPerBox: pack });
  return invoiceLineQtyText({ ...split, unitLabel: li.unitLabel });
}

/** SA-1408 item 2 (SA-1415): the take-off confirm. */
export const takeOffTitle = (item: string): string =>
  `Take ${item.trim() || "this item"} off this order?`;
export const TAKE_OFF_BODY =
  "It was marked delivered. Stock goes back on the shelf, and the invoice goes down. If the customer sent it back, use Return instead.";

/** After a save that corrected a delivered line. */
export const CORRECTED_SAVED_TITLE = "Saved. Delivered items corrected.";

type ModeLine = {
  id?: string;
  deliveredQty?: number | string | null;
} & Partial<LineEditModeFields>;

/** True when `line` is a delivered line the screen must not offer controls for. */
export function isLineDeliveredLocked(
  orderStatus: string | null | undefined,
  line: ModeLine,
): boolean {
  if (line.lineEditMode !== undefined) {
    // SA-1546 M1: only CORRECT changes the screen. A line the server marks LOCKED keeps master's web rule (locked on
    // PARTIALLY_DELIVERED only) until the server enforces LOCKED itself; the server's own refusal still stands.
    if (line.lineEditMode !== "LOCKED") return false;
    return !!orderStatus && LEGACY_LOCK_STATUSES.includes(orderStatus);
  }
  return (
    !!orderStatus &&
    LEGACY_LOCK_STATUSES.includes(orderStatus) &&
    Number(line.deliveredQty ?? 0) > 0
  );
}

/** An admin may correct this delivered line (the server said CORRECT). */
export const isLineCorrectable = (line: Partial<LineEditModeFields>): boolean =>
  line.lineEditMode === "CORRECT";

/**
 * SA-1533 (s): the take-off of a line the server said an admin may correct carries `deliveredTo: 0`: the confirm
 * ("Stock goes back on the shelf") is the admin saying nothing was delivered. Without it the server keeps master's
 * removal 409, so a bare take-off (mobile, an old build) never restocks a delivered line.
 */
export const takeOffFields = (
  line: Partial<LineEditModeFields> | undefined,
): { deliveredTo?: 0 } => (line && isLineCorrectable(line) ? { deliveredTo: 0 } : {});

/**
 * SA-1546 M2: the opt-in of a quantity correction. The server restates a delivered line's quantity, box split or piece
 * count only when the entry says `correctDelivered: true`; the screen sends it on a line the server said an admin may
 * correct, and only when the quantity changed. The server alone derives the corrected delivered figure.
 */
export const correctedQtyFields = (
  line: Partial<LineEditModeFields> | undefined,
  qtyChanged: boolean,
): { correctDelivered?: true } =>
  line && qtyChanged && isLineCorrectable(line) ? { correctDelivered: true } : {};

/** W-3624: lines locked when editing started, correctable since a reopen. One delivered meanwhile is not (W-3175). */
export const reopened = <L extends ModeLine>(opened: L[], now: ReadonlyArray<ModeLine>): L[] =>
  opened.map((l) =>
    l.lineEditMode === "LOCKED" && now.some((n) => n.id === l.id && isLineCorrectable(n))
      ? { ...l, lineEditMode: "CORRECT" }
      : l,
  );

/** The DELETE entries for the lines the user removed with the trash button. */
export const deleteUpdates = (
  lines: ReadonlyArray<ModeLine>,
  ids: ReadonlyArray<string>,
): ItemUpdate[] =>
  ids.map((id) => ({
    id,
    action: "DELETE",
    ...takeOffFields(lines.find((l) => l.id === id)),
  }));

/** The ids of the order's locked lines, for the edit builder. */
export function deliveredLockedLineIds(
  orderStatus: string | null | undefined,
  lines: ReadonlyArray<ModeLine>,
): Set<string> {
  return new Set(
    lines.filter((l) => isLineDeliveredLocked(orderStatus, l)).map((l) => l.id as string),
  );
}

/** The sentence under a locked line: the server's reason, worded in one place (`fillLockedCopy`). */
export function lockedLineHint(
  line: Partial<LineEditModeFields>,
  itemName?: string | null,
): string {
  const reason: LineLockedReason | null | undefined = line.lockedReason;
  if (!reason) return DELIVERED_LINE_LOCK_HINT;
  if (reason === "ROLE")
    return line.lockedOperatorNote
      ? `Delivered. ${OPERATOR_CORRECT_NOTE}`
      : DELIVERED_LINE_LOCK_HINT;
  return fillLockedCopy(reason, {
    item: itemName,
    invoiceNumber: line.lockedInvoiceNumber,
    status: line.lockedStatus,
  });
}

/**
 * The toast after a save: names a correction when the edit touched (changed or took off) a delivered line the server
 * said an admin may correct. `order.lineItems` are the lines as loaded, `pendingDeletes` the removed ones.
 */
export function savedTitle(
  order: { lineItems: ReadonlyArray<ModeLine> },
  items: ReadonlyArray<{
    id: string;
    correctable?: boolean;
    qty: number;
    originalQty: number;
    unitPrice?: number;
    originalUnitPrice?: number;
    boxSplit?: boolean;
    originalBoxSplit?: boolean;
    cancelled: boolean;
  }>,
  pendingDeletes: ReadonlyArray<string>,
): string {
  const correctable = new Set(order.lineItems.filter(isLineCorrectable).map((l) => l.id as string));
  const touched =
    pendingDeletes.some((id) => correctable.has(id)) ||
    items.some(
      (it) =>
        correctable.has(it.id) &&
        (it.cancelled ||
          it.qty !== it.originalQty ||
          it.unitPrice !== it.originalUnitPrice ||
          it.boxSplit !== it.originalBoxSplit), // 10 boxes made 10 loose pieces keep the number
    );
  return touched ? CORRECTED_SAVED_TITLE : "Order updated";
}
