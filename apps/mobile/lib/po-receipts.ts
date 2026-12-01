import type { PurchaseOrderReceipt } from "@routeflow/types";

/** One line of the PO detail's Receipts card (W-1477 S2a). Pure, so the screen's wording is unit-tested. */
export interface PoReceiptRow {
  id: string;
  /** "Received" or "Correction", the same words as web's Receipts table. */
  entry: string;
  product: string;
  /** Pieces, signed (a correction is negative), as web shows them. */
  quantity: number;
  /** Who posted it; "—" when no user was recorded. */
  by: string;
  /** The real timestamp (ISO); the screen renders it in the viewer's local time. */
  at: string;
}

/** The receipts history rows, newest first as the server sends them. Mirrors web's Receipts table. */
export function poReceiptRows(receipts: PurchaseOrderReceipt[] | null | undefined): PoReceiptRow[] {
  return (receipts ?? []).map((r) => ({
    id: r.id,
    entry: r.kind === "REVERSAL" ? "Correction" : "Received",
    product: r.productName ?? "—",
    quantity: r.quantity,
    by: r.receivedBy?.username ?? "—",
    at: r.at,
  }));
}

/** A receipt's time in the viewer's locale (a real instant, so never the calendar-date formatter). */
export function fmtReceiptAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
