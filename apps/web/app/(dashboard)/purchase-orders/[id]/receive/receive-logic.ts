import { poLineValueOf } from "@routeflow/pricing";
import {
  outstandingQty,
  overReceiptMessage,
  sayQty,
} from "../../../inventory/_components/purchase-orders-shared";

/** One PO line as the receive page reads it. `unitsPerBox` is the line's resolved pack (0/1 = not boxed). */
export interface ReceiveLine {
  id: string;
  qtyOrdered: number | string;
  qtyReceived: number | string;
  unitCost: number | string | null;
  totalCost?: number | string | null;
  packSize?: number | null;
  unitsPerBox: number;
}

/** What the clerk entered for a line, in pieces. */
export interface ReceiveEntry {
  arriving: number;
  damaged: number;
  /** W-2481: the day the arriving stock expires (YYYY-MM-DD), when the clerk typed one. */
  expiryDate?: string;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Still to come on this line (the one rule shared with the receive modal, purchase-orders-shared). */
export const outstandingOf = (l: ReceiveLine) => outstandingQty(l);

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
  const hold =
    e.damaged > e.arriving
      ? `${sayQty(e.damaged, l.unitsPerBox)} damaged is more than the ${sayQty(e.arriving, l.unitsPerBox)} arriving.`
      : overReceiptMessage(e.arriving, l, l.unitsPerBox);
  return { outstanding, accepted, damagedValue, hold };
}

/** Why Confirm is off (the first line's hold, or nothing arriving at all), or null when it is open. */
export function confirmBlock(lines: ReceiveLine[], entries: ReceiveEntry[]): string | null {
  for (let i = 0; i < lines.length; i++) {
    const hold = lineStatus(lines[i], entries[i]).hold;
    if (hold) return hold;
  }
  return entries.some((e) => e.arriving > 0)
    ? null
    : "Enter a quantity arriving on at least one line.";
}

export const canConfirm = (lines: ReceiveLine[], entries: ReceiveEntry[]) =>
  confirmBlock(lines, entries) === null;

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
      ...(entries[i].expiryDate ? { expiryDate: entries[i].expiryDate } : {}),
    })),
    ...(notes ? { notes } : {}),
    ...(vendorReference ? { vendorReference } : {}),
  };
}

/** A fresh Idempotency-Key. `crypto.randomUUID` is missing on a non-secure origin, so it falls back. */
export const newKey = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `rcv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
