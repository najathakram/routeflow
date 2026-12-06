import { formatQtySplit, normalizeBoxesPieces, poLineValueOf } from "@routeflow/pricing";

/** One PO line as the receive page reads it. `unitsPerBox` is the line's resolved pack (0/1 = not boxed). */
export interface ReceiveLine {
  id: string;
  qtyOrdered: number | string;
  qtyReceived: number | string;
  unitCost: number | string;
  totalCost?: number | string;
  packSize?: number | null;
  unitsPerBox: number;
}

/** What the clerk entered for a line, in pieces. */
export interface ReceiveEntry {
  arriving: number;
  damaged: number;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Still to come on this line (3 dp: quantities are Decimal(10,3), raw float subtraction leaves artifacts). */
export const outstandingOf = (l: ReceiveLine) =>
  Math.max(0, round3(Number(l.qtyOrdered ?? 0) - Number(l.qtyReceived ?? 0)));

const say = (l: ReceiveLine, n: number) => {
  if (!(l.unitsPerBox > 1)) return String(n);
  const s = normalizeBoxesPieces({ qty: n, unitsPerBox: l.unitsPerBox });
  return formatQtySplit({ qty: s.qty, boxes: s.boxes, pieces: s.pieces });
};

export interface ReceiveLineStatus {
  outstanding: number;
  /** Goes to stock: arriving - damaged, never below 0. */
  accepted: number;
  /** Money value of the damaged pieces (pricing helper), shown live. */
  damagedValue: number;
  /** Why Confirm is held for this line, or null. The API refuses both cases. */
  hold: string | null;
}

export function lineStatus(l: ReceiveLine, e: ReceiveEntry): ReceiveLineStatus {
  const outstanding = outstandingOf(l);
  const accepted = Math.max(0, round3(e.arriving - e.damaged));
  const damagedValue = poLineValueOf(
    {
      totalCost: Number(l.totalCost ?? 0),
      qtyOrdered: Number(l.qtyOrdered ?? 0),
      unitCost: Number(l.unitCost ?? 0),
      packSize: l.packSize ?? null,
    },
    e.damaged,
  );
  let hold: string | null = null;
  if (e.damaged > e.arriving) {
    hold = `${say(l, e.damaged)} damaged is more than the ${say(l, e.arriving)} arriving.`;
  } else if (e.arriving > outstanding) {
    const tail = outstanding === Number(l.qtyOrdered ?? 0) ? "ordered" : "still to come";
    hold = `${say(l, e.arriving)} is more than the ${say(l, outstanding)} ${tail}.`;
  }
  return { outstanding, accepted, damagedValue, hold };
}

export const canConfirm = (lines: ReceiveLine[], entries: ReceiveEntry[]) =>
  lines.every((l, i) => lineStatus(l, entries[i]).hold === null);

/** The POST body (api #5101/#5106): pieces only; damaged, notes and the supplier reference only when set. */
export function buildReceiveBody(
  lines: ReceiveLine[],
  entries: ReceiveEntry[],
  extra: { notes?: string; vendorReference?: string },
) {
  const notes = extra.notes?.trim();
  const vendorReference = extra.vendorReference?.trim();
  return {
    items: lines.map((l, i) => ({
      id: l.id,
      receivedQty: entries[i].arriving,
      ...(entries[i].damaged > 0 ? { damagedQty: entries[i].damaged } : {}),
    })),
    ...(notes ? { notes } : {}),
    ...(vendorReference ? { vendorReference } : {}),
  };
}
