import {
  buildEditedPOLine,
  buildPOLine,
  derivedCaseCost,
  normalizeBoxesPieces,
  roundUnitCost,
} from "@routeflow/pricing";
import type { PurchaseOrderLineNoteInput } from "@routeflow/types";
import type { UpdatePurchaseOrderItemInput } from "@/lib/api/inventory";
import {
  resolvePOLine,
  resolvePOLineAmounts,
  type POItem,
  type POLineItem,
  type PurchaseOrder,
  linePack,
} from "./purchase-orders-shared";

/**
 * Pure logic behind the Edit-PO modal (LANE-U step 6, web half) — kept out of the
 * component so the rules that protect stock are unit-testable without rendering.
 *
 * The rules mirror `PATCH /inventory/purchase-orders/:id` (see
 * InventoryService.updatePurchaseOrder): a re-apply restates the COST of what was
 * received, never its quantity, so a received line can never drop below what was
 * received, change product or be removed; extra quantity or a new line is
 * outstanding and is received later through the normal receive.
 */

// UpdatePurchaseOrderDto's bounds (apps/api/src/inventory/dto/update-purchase-order.dto.ts):
// the form mirrors them so a value the API would reject is explained here, not as a 400.
const MAX_LINES = 200;
export const MIN_QTY = 0.001;
export const MAX_QTY = 9_999_999;
export const MAX_COST = 999_999;
/** qtyOrdered is Decimal(10,3) — the DTO refuses more than 3 decimals. */
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** A form line: the create form's line plus what an EXISTING line carries. */
export interface EditLine extends POLineItem {
  /** Present on an existing line; absent on one added in the modal. */
  id?: string;
  /** Pieces already received on this line (0 for a new line). */
  received: number;
  /** Pieces ordered as stored; absent on a new line. */
  ordered?: number;
  sku?: string | null;
  packSize?: number | null;
  /** W-3632: a cost was typed on the line itself, which states the box it is shown at; a bulk change does not. */
  costTyped?: boolean;
  /** The stored line's own unit name; read-only here (the save never sends it). */
  unitLabel?: string | null;
  /** W-1484: undefined = the note is closed (none stored); a string = its input is open. */
  note?: string;
}

/** W-3632: the lowest quantity a received line takes: what arrived, or what was ordered when more arrived. */
export const lineFloor = (l: EditLine) => Math.min(l.received, l.ordered ?? l.received);

export const emptyEditLine = (): EditLine => ({
  productId: "",
  qty: "",
  unitCost: "",
  boxes: "",
  pieces: "",
  received: 0,
});

/**
 * A stored line as a form line. Boxed products are shown as Boxes + Pieces and a
 * Cost-per-Box — the same entry the Create form uses — so `resolvePOLine` converts
 * it back to pieces and a per-piece cost on save.
 */
export function toEditLine(item: POItem, livePack: number): EditLine {
  const unitsPerBox = linePack(item, livePack); // B699: the line's own stored pack wins
  const ordered = Number(item.qtyOrdered ?? 0);
  const cost = Number(item.unitCost ?? 0);
  const base = {
    id: item.id,
    productId: item.productId,
    received: Number(item.qtyReceived ?? 0),
    ordered,
    sku: item.sku ?? null,
    packSize: item.packSize ?? null,
    unitLabel: item.unitLabel ?? null,
    note: item.note || undefined,
    stored: storedRowOf(item),
  };
  if (unitsPerBox > 1) {
    const split = normalizeBoxesPieces({ qty: ordered, unitsPerBox });
    return {
      ...base,
      qty: "",
      boxes: String(split.boxes ?? 0),
      pieces: String(split.pieces ?? 0),
      // the case cost derived from the stored EXACT total when there is one (a new row of 1,000 cases at
      // $11,000.00 reads back 11), else honestly from the per-piece cost at 4 dp: an OLD drifted row (0.9167 a
      // piece, total 11,000.40) reads back 11.0004, never masked; the operator re-enters 11.00 (reading
      // never rewrites a row)
      unitCost: String(
        derivedCaseCost(cost, unitsPerBox, {
          totalCost: item.totalCost != null ? Number(item.totalCost) : null,
          qtyOrdered: ordered,
        }),
      ),
    };
  }
  return { ...base, qty: String(ordered), boxes: "", pieces: "", unitCost: String(cost) };
}

/**
 * The first reason this line set can't be saved, or null. Client-side mirror of what
 * the API refuses, so the operator hears it before the round trip.
 */
export function validateEditLines(
  lines: EditLine[],
  unitsPerBoxFor: (productId: string) => number,
): string | null {
  const filled = lines.filter((l) => l.productId || l.id);
  if (filled.length === 0) return "Add at least one line item.";
  if (filled.length > MAX_LINES) return `A purchase order can have at most ${MAX_LINES} lines.`;
  for (const l of filled) {
    if (!l.productId) return "Choose a product for every line.";
    const { qty, unitCost } = resolvePOLine(l, linePack(l, unitsPerBoxFor(l.productId)));
    if (!(qty > 0)) return "Every line needs a quantity above zero.";
    if (!(unitCost >= 0)) return "Every line needs a valid cost.";
    if (qty < MIN_QTY) return "Every line needs a quantity of at least 0.001.";
    if (qty > MAX_QTY) return "A line quantity can't be more than 9,999,999.";
    if (unitCost > MAX_COST) return "A line cost can't be more than 999,999.";
    if (l.id && qty < lineFloor(l)) {
      return (
        `A line can't go below what was already ${lineFloor(l) < l.received ? "ordered" : "received"} (${lineFloor(l)}). ` +
        "A received quantity only comes back out by recording a return."
      );
    }
  }
  return null;
}

/**
 * The PATCH `items` array. A boxed line goes as the ENTERED case figures (packSize, caseCost, cases,
 * loosePieces): the server computes quantity, per-piece cost and the exact total and ignores any client figure.
 * A per-piece line goes as pieces and a per-piece cost. Existing lines keep their id / sku (and pack size).
 */
export function buildUpdateItems(
  lines: EditLine[],
  unitsPerBoxFor: (productId: string) => number,
): UpdatePurchaseOrderItemInput[] {
  return lines
    .filter((l) => l.productId || l.id)
    .map((l) => {
      const upb = linePack(l, unitsPerBoxFor(l.productId)); // B699: stored pack wins
      if (upb > 1) {
        const a = resolvePOLineAmounts(l, upb);
        return {
          ...(l.id ? { id: l.id } : {}),
          productId: l.productId,
          packSize: upb,
          // Decimal(10,4) at most, as the DTO enforces
          caseCost: roundUnitCost(a.caseCost ?? 0),
          cases: a.cases ?? 0,
          loosePieces: a.loosePieces ?? 0,
          ...(l.id ? { sku: l.sku ?? null } : {}),
          ...(l.id && l.costTyped && !(Number(l.packSize) > 1) ? { packStated: true } : {}),
        };
      }
      const { qty, unitCost } = resolvePOLine(l, upb);
      return {
        ...(l.id ? { id: l.id } : {}),
        productId: l.productId,
        // 3dp quantity / 4dp per-piece cost — the stored precision the DTO enforces
        qtyOrdered: round3(qty),
        unitCost: roundUnitCost(unitCost),
        ...(l.id ? { sku: l.sku ?? null, packSize: l.packSize ?? null } : {}),
      };
    });
}

/**
 * W-1484: the `lineNotes` of a save: each kept line with an id whose trimmed note differs from the stored one. A
 * cleared note goes as `note: null` (the key is always sent). Notes are not money: they never count as a line change.
 */
export function lineNotesOf(
  po: { items: POItem[] },
  lines: EditLine[],
): PurchaseOrderLineNoteInput[] {
  const was = new Map(po.items.map((i) => [i.id, i.note ?? ""]));
  return lines.flatMap((l) => {
    const note = l.note?.trim();
    return l.id && note !== undefined && note !== was.get(l.id)
      ? [{ id: l.id, note: note || null }]
      : [];
  });
}

/** A stored line's row as the kept-line rule reads it (W-1756). */
function storedRowOf(item: POItem) {
  return {
    productId: item.productId,
    unitCost: Number(item.unitCost ?? 0),
    packSize: item.packSize ?? null,
    totalCost: item.totalCost != null ? Number(item.totalCost) : null,
    qtyOrdered: Number(item.qtyOrdered ?? 0),
  };
}

/**
 * What an update item stores: quantity, per-piece cost and the exact line total (null if it is unusable). A case
 * line goes through the server's own kept-line rule against its stored row (W-1756, R-2388): no second rule here.
 */
function amountsOf(it: UpdatePurchaseOrderItemInput, was: POItem) {
  try {
    return it.caseCost !== undefined
      ? buildEditedPOLine(
          {
            packSize: it.packSize ?? 0,
            caseCost: it.caseCost,
            cases: it.cases ?? 0,
            loosePieces: it.loosePieces ?? 0,
          },
          storedRowOf(was),
        )
      : buildPOLine({ qtyOrdered: it.qtyOrdered ?? 0, unitCost: it.unitCost ?? 0 });
  } catch {
    return null;
  }
}

/**
 * Did the operator actually change the lines (vs. only the header)? Tolerant of decimal round-trips. The line
 * TOTAL is compared too: re-entering the case cost 11.0004 as 11.00 changes the total (11,000.40 to 11,000.00)
 * with the same quantity and the same 4 dp per-piece cost, so quantity and cost alone would miss it.
 */
export function linesChanged(
  po: Pick<PurchaseOrder, "items">,
  items: UpdatePurchaseOrderItemInput[],
): boolean {
  const original = po.items ?? [];
  if (original.length !== items.length) return true;
  const byId = new Map(original.map((i) => [i.id, i]));
  for (const it of items) {
    const was = it.id ? byId.get(it.id) : undefined;
    if (!was) return true;
    if (was.productId !== it.productId) return true;
    const now = amountsOf(it, was);
    if (!now) return true;
    if (Math.abs(Number(was.qtyOrdered) - now.qtyOrdered) > 0.0005) return true;
    if (Math.abs(Number(was.unitCost) - now.unitCost) > 0.00005) return true;
    if (was.totalCost != null && Math.abs(Number(was.totalCost) - now.totalCost) > 0.005)
      return true;
  }
  return false;
}

/** A bulk action's result: the new lines, and one plain sentence per reason lines were left alone. */
export interface BulkResult {
  lines: EditLine[];
  skipped: string[];
}
const skippedSentence = (n: number, why: string) =>
  `${n} line${n === 1 ? "" : "s"} skipped: ${why}.`;

/** W-1991: one quantity on the picked lines (a boxed line takes it as boxes). Refused lines stay and are counted. */
export function bulkSetQuantity(
  lines: EditLine[],
  picked: ReadonlySet<number>,
  qty: number,
  unitsPerBoxFor: (productId: string) => number,
): BulkResult {
  const why = {
    whole: "a boxed line takes a whole number of boxes",
    big: "the quantity is more than a line can hold",
    below: "the quantity is below what already arrived",
  };
  const hit = { whole: 0, big: 0, below: 0 };
  const next = lines.map((l, i) => {
    if (!picked.has(i)) return l;
    const upb = linePack(l, unitsPerBoxFor(l.productId));
    const pieces = qty * Math.max(upb, 1);
    const refuse: keyof typeof hit | false =
      (upb > 1 && !Number.isInteger(qty) && "whole") ||
      (pieces > MAX_QTY && "big") ||
      (!!l.id && pieces < lineFloor(l) && "below");
    if (refuse) {
      hit[refuse]++;
      return l;
    }
    return upb > 1 ? { ...l, boxes: String(qty), pieces: "0" } : { ...l, qty: String(qty) };
  });
  const skipped = (Object.keys(hit) as (keyof typeof hit)[])
    .filter((k) => hit[k])
    .map((k) => skippedSentence(hit[k], why[k]));
  return { lines: next, skipped };
}

/** A cost the editor accepts: a real number from 0 to the DTO's maximum. */
export const costInRange = (n: number) => n >= 0 && n <= MAX_COST;

/**
 * W-1991 PR3b: one cost as typed on the picked lines, in each line's own unit (a boxed line's cost per box, a
 * per-piece line's piece cost): no box/piece conversion here, `buildUpdateItems` does that at Save.
 */
export function bulkSetCost(
  lines: EditLine[],
  picked: ReadonlySet<number>,
  cost: number,
): BulkResult {
  if (!costInRange(cost)) return { lines, skipped: [] };
  return {
    lines: lines.map((l, i) => (picked.has(i) ? { ...l, unitCost: String(cost) } : l)),
    skipped: [],
  };
}

/**
 * W-1991 PR3b: the picked lines' cost moved by a percent, 4 dp via `roundUnitCost` (a stored cost has 4 dp; the
 * 2 dp `roundMoney` would round a piece cost of 0.0916 to 0.09), on the line's own cost unit. A line with no cost,
 * or whose result is out of range, stays as it is and is counted.
 */
export function bulkChangeCost(
  lines: EditLine[],
  picked: ReadonlySet<number>,
  percent: number,
): BulkResult {
  const hit = { none: 0, range: 0 };
  const next = lines.map((l, i) => {
    if (!picked.has(i) || !(percent >= -100)) return l;
    const was = l.unitCost.trim() === "" ? NaN : Number(l.unitCost);
    if (!Number.isFinite(was)) {
      hit.none++;
      return l;
    }
    const product = was * (1 + percent / 100);
    const cost = Number.isFinite(product) ? roundUnitCost(product) : NaN; // an overflow is out of range, not 0
    if (!costInRange(cost)) {
      hit.range++;
      return l;
    }
    return { ...l, unitCost: String(cost) };
  });
  const why = {
    none: "a line with no cost can't be changed by a percent",
    range: `the new cost would be outside 0 to ${MAX_COST.toLocaleString("en-US")}`,
  };
  return {
    lines: next,
    skipped: (Object.keys(hit) as (keyof typeof hit)[])
      .filter((k) => hit[k])
      .map((k) => skippedSentence(hit[k], why[k])),
  };
}

/** W-1991: take the picked lines out; an arrived line stays, and the order keeps at least one line. */
export function bulkRemove(lines: EditLine[], picked: ReadonlySet<number>): BulkResult {
  let arrived = 0;
  const gone = new Set<number>();
  lines.forEach((l, i) => {
    if (!picked.has(i)) return;
    if (l.received > 0) arrived++;
    else gone.add(i);
  });
  const lastOne = gone.size > 0 && gone.size === lines.length;
  if (lastOne) gone.delete(Math.min(...gone));
  return {
    lines: lines.filter((_, i) => !gone.has(i)),
    skipped: [
      ...(arrived ? [skippedSentence(arrived, "a line that has arrived can't be removed")] : []),
      ...(lastOne ? [skippedSentence(1, "an order needs at least one line")] : []),
    ],
  };
}

/** A PO whose stock was already touched — edits to its lines need the operator's say on inventory. */
export const isReceived = (po: Pick<PurchaseOrder, "status">) =>
  po.status === "PARTIAL" || po.status === "RECEIVED";

/** Can this PO be edited at all? (CLOSED can't.) */
// W-1477 S2b: a cancelled PO is as final as a closed one.
export const isEditable = (po: Pick<PurchaseOrder, "status">) =>
  po.status !== "CLOSED" && po.status !== "CANCELLED";

/** Explain the API's refusals in operator terms; null = not one we know, show the server text. */
export function explainEditError(err: unknown): string | null {
  const data = (err as { response?: { data?: { code?: string; message?: string | string[] } } })
    ?.response?.data;
  if (data?.code === "PO_LOT_PARTIALLY_CONSUMED") {
    return (
      "Part of what was received on this purchase order has already been sold or used, so its cost " +
      "can't be restated in stock. Choose “Keep stock as is” to change the document only."
    );
  }
  // A class-validator 400 carries message: string[] — show it as one readable sentence.
  const message = Array.isArray(data?.message) ? data.message.join("; ") : data?.message;
  return message || null;
}
